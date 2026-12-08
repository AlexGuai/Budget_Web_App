// Sincronizzazione con Notion tramite:
// - Cloudflare Worker sicuro (consigliato: funziona da GitHub Pages e telefono, token custodito lato server)
// - oppure proxy locale (/api/notion/* in start_server.ps1) con token manuale
// Pre-configurato sugli ID reali di Hub Famiglia!

const DEFAULT_SUMMARY_PAGE_ID = '42fac474-f00f-8190-a9e3-f88bdf0697b9'; // Bilancio & Storico Spese Famiglia
const DEFAULT_PAYMENTS_DB_ID = '42dac474-f00f-81a8-8d42-feaabffab236';  // Pagamenti, Scadenze & Documenti
const DEFAULT_PROXY_BASE = ''; // Inserire qui l'URL del Cloudflare Worker una volta pubblicato (es. https://eurobudget-notion.xxx.workers.dev)

export class NotionSyncManager {
  constructor() {
    this.token = localStorage.getItem('eb_notion_token') || '';
    this.summaryPageId = localStorage.getItem('eb_notion_summary_id') || DEFAULT_SUMMARY_PAGE_ID;
    this.paymentsDbId = localStorage.getItem('eb_notion_payments_db') || DEFAULT_PAYMENTS_DB_ID;
    const savedProxy = localStorage.getItem('eb_notion_proxy');
    this.proxyBase = savedProxy !== null ? savedProxy : DEFAULT_PROXY_BASE;
    const savedAuto = localStorage.getItem('eb_notion_autosync');
    this.autoSyncOnDrivePush = savedAuto === null ? true : savedAuto === '1';
  }

  saveConfig({ token, summaryPageId, paymentsDbId, proxyBase, autoSyncOnDrivePush }) {
    if (token !== undefined) {
      this.token = token.trim();
      localStorage.setItem('eb_notion_token', this.token);
    }
    if (summaryPageId !== undefined) {
      this.summaryPageId = summaryPageId.trim() || DEFAULT_SUMMARY_PAGE_ID;
      localStorage.setItem('eb_notion_summary_id', this.summaryPageId);
    }
    if (paymentsDbId !== undefined) {
      this.paymentsDbId = paymentsDbId.trim() || DEFAULT_PAYMENTS_DB_ID;
      localStorage.setItem('eb_notion_payments_db', this.paymentsDbId);
    }
    if (proxyBase !== undefined) {
      this.proxyBase = proxyBase.trim().replace(/\/+$/, '') || DEFAULT_PROXY_BASE;
      localStorage.setItem('eb_notion_proxy', this.proxyBase);
    }
    if (autoSyncOnDrivePush !== undefined) {
      this.autoSyncOnDrivePush = Boolean(autoSyncOnDrivePush);
      localStorage.setItem('eb_notion_autosync', this.autoSyncOnDrivePush ? '1' : '0');
    }
  }

  isRemoteWorker() {
    return /^https?:\/\//i.test(this.proxyBase);
  }

  isConfigured({ googleAccessToken = null } = {}) {
    if (this.isRemoteWorker()) {
      return Boolean(googleAccessToken);
    }
    // Proxy locale solo su localhost
    const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    return isLocal && Boolean(this.token);
  }

  async _callNotion(path, method = 'GET', body = null, { googleAccessToken = null } = {}) {
    const useWorker = this.isRemoteWorker();
    const base = useWorker ? this.proxyBase : '/api/notion';

    const headers = {
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json'
    };

    if (useWorker) {
      if (!googleAccessToken) {
        throw new Error('Effettua prima "Accedi con Google" per autenticare la sincronizzazione Notion.');
      }
      headers['X-Google-Token'] = googleAccessToken;
    } else {
      const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
      if (!isLocal) {
        throw new Error('Inserisci l\'URL del Cloudflare Worker nella scheda Sync per usare Notion da GitHub Pages.');
      }
      if (!this.token) {
        throw new Error('Inserisci prima il tuo Notion Integration Token nella scheda Sync.');
      }
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    const opts = { method, headers };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(`${base}${path}`, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || `Errore Notion (${res.status})`);
    }
    return data;
  }

  // Aggiunge un blocco riepilogo aggiornato in fondo alla pagina Bilancio su Notion
  async syncSummarySnapshot(db, year = new Date().getFullYear(), auth = {}) {
    const accs = db.getAccounts();
    const dateEnd = `${year}-12-31`;
    const totMetrics = db.computePeriodMetrics(dateEnd, 0);
    const fmt = (c) => (c / 100).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';

    const lines = [
      `📅 Aggiornamento automatico da EuroBudget Web (${new Date().toLocaleString('it-IT')})`,
      `🏦 Saldo Totale Conti (${year}): ${fmt(totMetrics.saldoFinAnno)}`,
      `📈 Entrate ${year}: ${fmt(totMetrics.entFinAnno)}  |  📉 Uscite ${year}: ${fmt(totMetrics.uscFinAnno)}  |  Netto: ${fmt(totMetrics.gainFinAnno)}`
    ];

    const accBullets = accs
      .map(a => {
        const m = db.computePeriodMetrics(dateEnd, a.id);
        return { name: a.name, bal: m.saldoFinAnno };
      })
      .filter(x => x.bal !== 0)
      .map(x => ({
        object: 'block',
        type: 'bulleted_list_item',
        bulleted_list_item: {
          rich_text: [{ type: 'text', text: { content: `${x.name}: ${fmt(x.bal)}` } }]
        }
      }));

    const children = [
      { object: 'block', type: 'divider', divider: {} },
      {
        object: 'block',
        type: 'callout',
        callout: {
          icon: { type: 'emoji', emoji: '🔄' },
          color: 'blue_background',
          rich_text: [{ type: 'text', text: { content: lines.join('\n') } }]
        }
      },
      ...accBullets
    ];

    return this._callNotion(`/blocks/${this.summaryPageId}/children`, 'PATCH', { children }, auth);
  }

  // Invia un singolo movimento al database "Pagamenti, Scadenze & Documenti"
  async pushTransactionToPaymentsDb(tx, accountName, auth = {}) {
    const props = {
      'Titolo': {
        title: [{ type: 'text', text: { content: tx.description || tx.category || 'Movimento' } }]
      },
      'Importo (€)': {
        number: +(Math.abs(tx.amount_cents) / 100).toFixed(2)
      },
      'Data Pagamento': {
        date: { start: tx.date }
      },
      'Stato': {
        status: { name: 'Pagato' }
      },
      'Note / Parole chiave': {
        rich_text: [{ type: 'text', text: { content: `Categoria: ${tx.category} | Conto: ${accountName}` } }]
      }
    };
    if (tx.receipt_url) {
      props['Link Google Drive'] = { url: tx.receipt_url };
    }

    return this._callNotion('/pages', 'POST', {
      parent: { database_id: this.paymentsDbId },
      properties: props
    }, auth);
  }
}
