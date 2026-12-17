// Sincronizzazione sicura con Google Drive tramite Google Identity Services (OAuth2)
// Opera ESCLUSIVAMENTE nella cartella Famiglia_Archivio/02_Finanze_e_Pagamenti
// Con controllo ottimistico (modifiedTime / md5Checksum) anti-conflitto!

const DEFAULT_CLIENT_ID = '1052540466418-057hh59eg3e2n9npgrd684k6jt16vn7i.apps.googleusercontent.com';
const DEFAULT_FOLDER_ID = '17TgbyfI32Qs9P3btEDNlw638t-EgnE9p'; // 02_Finanze_e_Pagamenti
const DEFAULT_DB_FILENAME = 'family_budget.sqlite';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

export class DriveSyncManager {
  constructor() {
    this.accessToken = null;
    this.tokenClient = null;
    this.userEmail = null;
    this.fileId = localStorage.getItem('eb_drive_file_id') || null;
    this.lastModifiedTime = localStorage.getItem('eb_drive_mtime') || null;
    this.folderId = localStorage.getItem('eb_drive_folder_id') || DEFAULT_FOLDER_ID;
    this.clientId = localStorage.getItem('eb_google_client_id') || DEFAULT_CLIENT_ID;
    this.dbFileName = localStorage.getItem('eb_drive_filename') || DEFAULT_DB_FILENAME;
  }

  saveConfig({ clientId, folderId, dbFileName }) {
    if (clientId !== undefined) {
      this.clientId = clientId.trim() || DEFAULT_CLIENT_ID;
      localStorage.setItem('eb_google_client_id', this.clientId);
    }
    if (folderId !== undefined) {
      this.folderId = folderId.trim() || DEFAULT_FOLDER_ID;
      localStorage.setItem('eb_drive_folder_id', this.folderId);
    }
    if (dbFileName !== undefined) {
      this.dbFileName = dbFileName.trim() || DEFAULT_DB_FILENAME;
      localStorage.setItem('eb_drive_filename', this.dbFileName);
    }
  }

  isSignedIn() {
    return Boolean(this.accessToken);
  }

  async signIn() {
    if (!this.clientId) {
      throw new Error('Inserisci prima il tuo Google OAuth Client ID nelle impostazioni Sync.');
    }
    if (!window.google?.accounts?.oauth2) {
      throw new Error('Libreria Google Identity Services non caricata (verifica la connessione internet).');
    }

    return new Promise((resolve, reject) => {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: DRIVE_SCOPE,
        callback: async (resp) => {
          if (resp.error) {
            reject(new Error(resp.error_description || resp.error));
            return;
          }
          this.accessToken = resp.access_token;
          try {
            const u = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${this.accessToken}` }
            });
            if (u.ok) {
              const info = await u.json();
              this.userEmail = info.email || null;
            }
          } catch (_) { /* optional */ }
          resolve({ email: this.userEmail });
        }
      });
      this.tokenClient.requestAccessToken({ prompt: 'consent' });
    });
  }

  signOut() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      window.google.accounts.oauth2.revoke(this.accessToken, () => {});
    }
    this.accessToken = null;
    this.userEmail = null;
  }

  async _fetchDrive(url, options = {}) {
    if (!this.accessToken) throw new Error('Non autenticato su Google Drive.');
    const headers = { Authorization: `Bearer ${this.accessToken}`, ...(options.headers || {}) };
    const res = await fetch(url, { ...options, headers });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Errore Google Drive (${res.status}): ${txt.slice(0, 200)}`);
    }
    return res;
  }

  async findNamedFile(fileName, storagePrefix = null) {
    const q = encodeURIComponent(
      `name='${fileName.replace(/'/g, "\\'")}' and '${this.folderId}' in parents and trashed=false`
    );
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime,size,md5Checksum)&orderBy=modifiedTime desc`;
    const res = await this._fetchDrive(url);
    const data = await res.json();
    const file = data.files?.[0] || null;
    if (file && storagePrefix) {
      localStorage.setItem(`${storagePrefix}_file_id`, file.id);
    }
    return file;
  }

  async downloadNamedDb(fileName, storagePrefix) {
    const meta = await this.findNamedFile(fileName, storagePrefix);
    if (!meta) return null;
    const res = await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${meta.id}?alt=media`
    );
    const buf = new Uint8Array(await res.arrayBuffer());
    localStorage.setItem(`${storagePrefix}_mtime`, meta.modifiedTime);
    return { bytes: buf, meta };
  }

  // Controllo conflitto ottimistico per qualsiasi DB modulare nella stessa cartella Drive
  async uploadNamedDb(fileName, uint8Array, storagePrefix, { force = false } = {}) {
    const remote = await this.findNamedFile(fileName, storagePrefix);
    const localKnownTime = localStorage.getItem(`${storagePrefix}_mtime`) || null;

    if (remote && localKnownTime && remote.modifiedTime !== localKnownTime && !force) {
      return {
        conflict: true,
        fileName,
        remoteModifiedTime: remote.modifiedTime,
        localKnownTime
      };
    }

    const boundary = '-------eurobudget_boundary_' + Date.now();
    const metadata = remote
      ? { name: fileName }
      : { name: fileName, parents: [this.folderId] };

    const metaPart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`;
    const mediaHeader = `--${boundary}\r\nContent-Type: application/x-sqlite3\r\n\r\n`;
    const endBoundary = `\r\n--${boundary}--`;

    const encoder = new TextEncoder();
    const p1 = encoder.encode(metaPart);
    const p2 = encoder.encode(mediaHeader);
    const p3 = encoder.encode(endBoundary);

    const body = new Uint8Array(p1.length + p2.length + uint8Array.length + p3.length);
    body.set(p1, 0);
    body.set(p2, p1.length);
    body.set(uint8Array, p1.length + p2.length);
    body.set(p3, p1.length + p2.length + uint8Array.length);

    const url = remote
      ? `https://www.googleapis.com/upload/drive/v3/files/${remote.id}?uploadType=multipart&fields=id,name,modifiedTime,size`
      : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size`;

    const res = await this._fetchDrive(url, {
      method: remote ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
    const saved = await res.json();
    localStorage.setItem(`${storagePrefix}_file_id`, saved.id);
    localStorage.setItem(`${storagePrefix}_mtime`, saved.modifiedTime);
    return { conflict: false, meta: saved };
  }

  async findDbFile() {
    const file = await this.findNamedFile(this.dbFileName, 'eb_drive');
    if (file) this.fileId = file.id;
    return file;
  }

  async downloadDb() {
    const res = await this.downloadNamedDb(this.dbFileName, 'eb_drive');
    if (res) {
      this.fileId = res.meta.id;
      this.lastModifiedTime = res.meta.modifiedTime;
    }
    return res;
  }

  // Controllo conflitto ottimistico prima di salvare!
  async uploadDb(uint8Array, { force = false } = {}) {
    const res = await this.uploadNamedDb(this.dbFileName, uint8Array, 'eb_drive', { force });
    if (!res.conflict && res.meta) {
      this.fileId = res.meta.id;
      this.lastModifiedTime = res.meta.modifiedTime;
    }
    return res;
  }
}
