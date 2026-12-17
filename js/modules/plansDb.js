// Motore SQLite separato per il modulo "Conti Famiglia" (family_plans.sqlite)
// Salva un file SQLite dedicato nella stessa cartella Drive del bilancio (02_Finanze_e_Pagamenti)
// e crea UNA TABELLA SQLite dedicata per ogni piano di pagamento (es. plan_1_google_ai_pro_5_tb).

const IDB_NAME = 'EuroBudgetWebDB';
const IDB_STORE = 'sqlite_blobs';
const IDB_KEY = 'family_plans_db';
export const PLANS_DRIVE_FILENAME = 'family_plans.sqlite';
export const PLANS_DRIVE_PREFIX = 'eb_drive_plans';

function openIDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveBlobToIDB(uint8) {
  const idb = await openIDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(uint8, IDB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadBlobFromIDB() {
  const idb = await openIDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

function slugify(str) {
  return String(str || 'piano')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36) || 'piano';
}

function sanitizeTableName(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Nome tabella non valido: ${name}`);
  }
  return name;
}

// Suddivide un importo in centesimi equamente tra N membri (gestendo l'eventuale centesimo di resto sul pagante)
export function splitAmountEvenly(totalCents, participantIds, payerMemberId = null) {
  const n = participantIds.length;
  if (n <= 0) return {};
  const base = Math.floor(totalCents / n);
  const rem = totalCents - base * n;
  const shares = {};
  if (rem > 0 && payerMemberId && participantIds.includes(payerMemberId) && rem === n - 1) {
    for (const mid of participantIds) {
      shares[mid] = mid === payerMemberId ? base : base + 1;
    }
    return shares;
  }
  const ordered = [...participantIds].sort((a, b) => (a === payerMemberId ? 1 : b === payerMemberId ? -1 : a - b));
  ordered.forEach((mid, idx) => {
    shares[mid] = base + (idx < rem ? 1 : 0);
  });
  return shares;
}

// Chiave di raggruppamento per finanze unite (es. Giovanni e Maria -> "Giovanni & Maria")
export function getEntityKey(member) {
  const grp = (member?.group_name || '').trim();
  return grp ? `grp:${grp}` : `mem:${member?.id || 0}`;
}

export function getEntityLabel(member) {
  const grp = (member?.group_name || '').trim();
  return grp || member?.name || `#${member?.id || 0}`;
}

// Algoritmo di compensazione minima: trasforma una lista di saldi netti { key, label, color, balanceCents }
// in trasferimenti diretti [{ from, to, cents }] ("Chi deve a chi quanto")
export function computeMinimalTransfers(entities) {
  const debtors = entities
    .filter(e => e.balanceCents < 0)
    .map(e => ({ ...e, rem: -e.balanceCents }))
    .sort((a, b) => b.rem - a.rem);
  const creditors = entities
    .filter(e => e.balanceCents > 0)
    .map(e => ({ ...e, rem: e.balanceCents }))
    .sort((a, b) => b.rem - a.rem);

  const transfers = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i];
    const c = creditors[j];
    const amt = Math.min(d.rem, c.rem);
    if (amt > 0) {
      transfers.push({
        fromKey: d.key,
        fromLabel: d.label,
        fromColor: d.color,
        toKey: c.key,
        toLabel: c.label,
        toColor: c.color,
        cents: amt
      });
    }
    d.rem -= amt;
    c.rem -= amt;
    if (d.rem === 0) i++;
    if (c.rem === 0) j++;
  }
  return transfers;
}

export class FamilyPlansDatabase {
  constructor() {
    this.SQL = null;
    this.db = null;
    this.dirty = false;
  }

  async init(existingSQL = null) {
    if (existingSQL) {
      this.SQL = existingSQL;
    } else {
      if (!window.initSqlJs) {
        throw new Error('sql.js non caricato.');
      }
      this.SQL = await window.initSqlJs({
        locateFile: (file) => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/${file}`
      });
    }

    const saved = await loadBlobFromIDB();
    if (saved) {
      this.db = new this.SQL.Database(new Uint8Array(saved));
      this._ensureSchema();
      this._migrateRealNames();
      return { restoredFromCache: true };
    }

    this.db = new this.SQL.Database();
    this._ensureSchema();
    this._seedDefaultMembers();
    await this.persist();
    return { restoredFromCache: false };
  }

  _ensureSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS _members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        email TEXT DEFAULT '',
        color TEXT DEFAULT '#3b82f6',
        group_name TEXT DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS _plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL,
        table_name TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'subscription', -- 'subscription' | 'loan' | 'shared'
        icon TEXT NOT NULL DEFAULT '💳',
        payer_member_id INTEGER,
        monthly_amount_cents INTEGER NOT NULL DEFAULT 0,
        billing_day INTEGER NOT NULL DEFAULT 1,
        total_amount_cents INTEGER NOT NULL DEFAULT 0,
        creditor_member_id INTEGER,
        debtor_member_id INTEGER,
        active_member_ids_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);

    // Migrazione schema se il DB proviene dalla prima versione senza group_name
    try {
      const cols = this._queryAll('PRAGMA table_info(_members)').map(c => c.name);
      if (!cols.includes('group_name')) {
        this.db.run("ALTER TABLE _members ADD COLUMN group_name TEXT DEFAULT ''");
      }
    } catch (_) { /* ignore */ }
  }

  _migrateRealNames() {
    // Aggiorna eventuali vecchi nomi generici ("Papà", "Mamma", "Sorella") ai nomi reali della famiglia
    const renames = [
      ['Papà', 'Giovanni', 'Giovanni & Maria'],
      ['Mamma', 'Maria', 'Giovanni & Maria'],
      ['Sorella', 'Jennifer', '']
    ];
    let changed = false;
    for (const [oldName, newName, grp] of renames) {
      const row = this._queryOne('SELECT id FROM _members WHERE name = ?', [oldName]);
      const existsNew = this._queryOne('SELECT id FROM _members WHERE name = ?', [newName]);
      if (row && !existsNew) {
        this.db.run('UPDATE _members SET name = ?, group_name = ? WHERE id = ?', [newName, grp, row.id]);
        changed = true;
      }
    }
    // Assicura che Giovanni e Maria abbiano le finanze unite di default se group_name è vuoto
    const gio = this._queryOne("SELECT id, group_name FROM _members WHERE name = 'Giovanni'");
    const mar = this._queryOne("SELECT id, group_name FROM _members WHERE name = 'Maria'");
    if (gio && !gio.group_name) {
      this.db.run("UPDATE _members SET group_name = 'Giovanni & Maria' WHERE id = ?", [gio.id]);
      changed = true;
    }
    if (mar && !mar.group_name) {
      this.db.run("UPDATE _members SET group_name = 'Giovanni & Maria' WHERE id = ?", [mar.id]);
      changed = true;
    }
    if (changed) {
      this.persist().catch(() => {});
    }
  }

  _seedDefaultMembers() {
    const existing = this._queryOne('SELECT COUNT(*) as c FROM _members');
    if (existing && existing.c > 0) return;
    const defaults = [
      ['Alessandro', 'alessandro.guaitini@gmail.com', '#3b82f6', ''],
      ['Giovanni', 'guaitini67@gmail.com', '#10b981', 'Giovanni & Maria'],
      ['Maria', 'marialindachristian@gmail.com', '#f59e0b', 'Giovanni & Maria'],
      ['Jennifer', 'jenniferguaitini@gmail.com', '#ec4899', '']
    ];
    const stmt = this.db.prepare('INSERT OR IGNORE INTO _members (name, email, color, group_name, active) VALUES (?, ?, ?, ?, 1)');
    for (const [name, email, color, groupName] of defaults) {
      stmt.run([name, email, color, groupName]);
    }
    stmt.free();
  }

  _createPlanTable(tableName) {
    const safe = sanitizeTableName(tableName);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS "${safe}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_date TEXT NOT NULL,
        entry_type TEXT NOT NULL,            -- 'charge' | 'payment' | 'adjustment'
        period_ym TEXT DEFAULT '',           -- YYYY-MM per quote mensili
        amount_cents INTEGER NOT NULL,
        member_id INTEGER,                   -- chi ha pagato la spesa (charge) o chi ha versato (payment)
        participants_json TEXT DEFAULT '[]', -- array member_id che dividono una 'charge'
        shares_json TEXT DEFAULT '{}',       -- mappa { memberId: cents }
        description TEXT DEFAULT '',
        linked_budget_tx_id INTEGER,         -- id movimento in family_budget.sqlite (opzionale)
        linked_budget_info TEXT DEFAULT '',
        created_by TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }

  _queryAll(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  _queryOne(sql, params = []) {
    const rows = this._queryAll(sql, params);
    return rows[0] || null;
  }

  async persist() {
    const data = this.db.export();
    await saveBlobToIDB(data);
    return data;
  }

  exportBytes() {
    return this.db.export();
  }

  async loadFromBytes(uint8Array) {
    if (this.db) this.db.close();
    this.db = new this.SQL.Database(uint8Array);
    this._ensureSchema();
    this._migrateRealNames();
    for (const p of this.getPlans({ includeArchived: true })) {
      this._createPlanTable(p.table_name);
    }
    this.dirty = false;
    await this.persist();
  }

  // --- MEMBRI & NUCLEI (FINANZE UNITE) ---
  getMembers({ includeInactive = false } = {}) {
    return this._queryAll(
      includeInactive
        ? 'SELECT * FROM _members ORDER BY id ASC'
        : 'SELECT * FROM _members WHERE active = 1 ORDER BY id ASC'
    );
  }

  async addMember({ name, email = '', color = '#8b5cf6', groupName = '' }) {
    const clean = name.trim();
    if (!clean) throw new Error('Inserisci il nome del membro.');
    this.db.run(
      'INSERT INTO _members (name, email, color, group_name, active) VALUES (?, ?, ?, ?, 1)',
      [clean, email.trim(), color, groupName.trim()]
    );
    const id = this._queryOne('SELECT last_insert_rowid() as id')?.id;
    this.dirty = true;
    await this.persist();
    return id;
  }

  async updateMember(memberId, { name, email, color, groupName }) {
    const cur = this._queryOne('SELECT * FROM _members WHERE id = ?', [memberId]);
    if (!cur) throw new Error('Membro non trovato.');
    this.db.run(
      'UPDATE _members SET name = ?, email = ?, color = ?, group_name = ? WHERE id = ?',
      [
        name !== undefined ? name.trim() : cur.name,
        email !== undefined ? email.trim() : cur.email,
        color !== undefined ? color : cur.color,
        groupName !== undefined ? groupName.trim() : (cur.group_name || ''),
        memberId
      ]
    );
    this.dirty = true;
    await this.persist();
  }

  // --- PIANI (1 TABELLA SQLITE PER OGNI PIANO) ---
  getPlans({ includeArchived = false } = {}) {
    const sql = includeArchived
      ? 'SELECT * FROM _plans ORDER BY archived ASC, id ASC'
      : 'SELECT * FROM _plans WHERE archived = 0 ORDER BY id ASC';
    return this._queryAll(sql).map(p => ({
      ...p,
      active_member_ids: JSON.parse(p.active_member_ids_json || '[]')
    }));
  }

  getPlanById(planId) {
    const p = this._queryOne('SELECT * FROM _plans WHERE id = ?', [planId]);
    if (!p) return null;
    return {
      ...p,
      active_member_ids: JSON.parse(p.active_member_ids_json || '[]')
    };
  }

  async createPlan({
    name,
    type = 'subscription',
    icon = '💳',
    payerMemberId = null,
    monthlyAmountCents = 0,
    billingDay = 1,
    totalAmountCents = 0,
    creditorMemberId = null,
    debtorMemberId = null,
    activeMemberIds = [],
    notes = ''
  }) {
    const cleanName = (name || '').trim();
    if (!cleanName) throw new Error('Inserisci un nome per il piano.');

    const slug = slugify(cleanName);
    const nextRow = this._queryOne('SELECT COALESCE(MAX(id), 0) + 1 as nid FROM _plans');
    const nextId = nextRow?.nid || 1;
    const tableName = sanitizeTableName(`plan_${nextId}_${slug}`);
    const now = new Date().toISOString();

    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run(`
        INSERT INTO _plans (
          slug, table_name, name, type, icon, payer_member_id,
          monthly_amount_cents, billing_day, total_amount_cents,
          creditor_member_id, debtor_member_id, active_member_ids_json,
          notes, archived, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `, [
        slug, tableName, cleanName, type, icon || '💳', payerMemberId || null,
        Math.round(monthlyAmountCents || 0), Math.min(28, Math.max(1, parseInt(billingDay || 1, 10))),
        Math.round(totalAmountCents || 0), creditorMemberId || null, debtorMemberId || null,
        JSON.stringify(activeMemberIds || []), notes || '', now
      ]);
      const planId = this._queryOne('SELECT last_insert_rowid() as id')?.id;
      this._createPlanTable(tableName);
      this.db.run('COMMIT;');
      this.dirty = true;
      await this.persist();
      return this.getPlanById(planId);
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
  }

  async updatePlan(planId, updates) {
    const plan = this.getPlanById(planId);
    if (!plan) throw new Error('Piano non trovato.');
    const next = {
      name: updates.name !== undefined ? updates.name.trim() : plan.name,
      icon: updates.icon !== undefined ? updates.icon : plan.icon,
      monthly_amount_cents: updates.monthlyAmountCents !== undefined ? Math.round(updates.monthlyAmountCents) : plan.monthly_amount_cents,
      billing_day: updates.billingDay !== undefined ? Math.min(28, Math.max(1, parseInt(updates.billingDay, 10))) : plan.billing_day,
      total_amount_cents: updates.totalAmountCents !== undefined ? Math.round(updates.totalAmountCents) : plan.total_amount_cents,
      payer_member_id: updates.payerMemberId !== undefined ? updates.payerMemberId : plan.payer_member_id,
      creditor_member_id: updates.creditorMemberId !== undefined ? updates.creditorMemberId : plan.creditor_member_id,
      debtor_member_id: updates.debtorMemberId !== undefined ? updates.debtorMemberId : plan.debtor_member_id,
      active_member_ids_json: updates.activeMemberIds !== undefined ? JSON.stringify(updates.activeMemberIds) : plan.active_member_ids_json,
      notes: updates.notes !== undefined ? updates.notes : plan.notes,
      archived: updates.archived !== undefined ? (updates.archived ? 1 : 0) : plan.archived
    };
    this.db.run(`
      UPDATE _plans SET
        name=?, icon=?, monthly_amount_cents=?, billing_day=?, total_amount_cents=?,
        payer_member_id=?, creditor_member_id=?, debtor_member_id=?, active_member_ids_json=?,
        notes=?, archived=?
      WHERE id=?
    `, [
      next.name, next.icon, next.monthly_amount_cents, next.billing_day, next.total_amount_cents,
      next.payer_member_id, next.creditor_member_id, next.debtor_member_id, next.active_member_ids_json,
      next.notes, next.archived, planId
    ]);
    this.dirty = true;
    await this.persist();
    return this.getPlanById(planId);
  }

  async deletePlan(planId) {
    const plan = this.getPlanById(planId);
    if (!plan) return;
    const safe = sanitizeTableName(plan.table_name);
    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run(`DROP TABLE IF EXISTS "${safe}"`);
      this.db.run('DELETE FROM _plans WHERE id = ?', [planId]);
      this.db.run('COMMIT;');
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
    this.dirty = true;
    await this.persist();
  }

  // --- MOVIMENTI DI UN PIANO (NELLA SUA TABELLA DEDICATA) ---
  getPlanEntries(planId) {
    const plan = this.getPlanById(planId);
    if (!plan) return [];
    const safe = sanitizeTableName(plan.table_name);
    return this._queryAll(`SELECT * FROM "${safe}" ORDER BY entry_date DESC, id DESC`).map(r => ({
      ...r,
      participants: JSON.parse(r.participants_json || '[]'),
      shares: JSON.parse(r.shares_json || '{}')
    }));
  }

  getPlanEntryById(planId, entryId) {
    const plan = this.getPlanById(planId);
    if (!plan) return null;
    const safe = sanitizeTableName(plan.table_name);
    const r = this._queryOne(`SELECT * FROM "${safe}" WHERE id = ?`, [entryId]);
    if (!r) return null;
    return {
      ...r,
      participants: JSON.parse(r.participants_json || '[]'),
      shares: JSON.parse(r.shares_json || '{}')
    };
  }

  async addPlanEntry(planId, {
    entryDate,
    entryType,
    periodYm = '',
    amountCents,
    memberId = null,
    participants = [],
    shares = null,
    description = '',
    linkedBudgetTxId = null,
    linkedBudgetInfo = '',
    createdBy = ''
  }) {
    const plan = this.getPlanById(planId);
    if (!plan) throw new Error('Piano non trovato.');
    const safe = sanitizeTableName(plan.table_name);
    const absCents = Math.abs(Math.round(amountCents || 0));
    if (absCents <= 0) throw new Error('Inserisci un importo maggiore di 0.');

    let computedShares = shares;
    if (entryType === 'charge' && (!computedShares || Object.keys(computedShares).length === 0)) {
      const pList = participants.length ? participants : plan.active_member_ids;
      computedShares = splitAmountEvenly(absCents, pList, memberId || plan.payer_member_id);
    }

    const now = new Date().toISOString();
    this.db.run(`
      INSERT INTO "${safe}" (
        entry_date, entry_type, period_ym, amount_cents, member_id,
        participants_json, shares_json, description,
        linked_budget_tx_id, linked_budget_info, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      entryDate || now.slice(0, 10),
      entryType,
      periodYm || '',
      absCents,
      memberId || null,
      JSON.stringify(participants || []),
      JSON.stringify(computedShares || {}),
      (description || '').trim(),
      linkedBudgetTxId || null,
      linkedBudgetInfo || '',
      createdBy || '',
      now
    ]);
    const id = this._queryOne('SELECT last_insert_rowid() as id')?.id;
    this.dirty = true;
    await this.persist();
    return id;
  }

  async updatePlanEntry(planId, entryId, {
    entryDate,
    periodYm = '',
    amountCents,
    memberId = null,
    participants = [],
    description = ''
  }) {
    const plan = this.getPlanById(planId);
    const existing = this.getPlanEntryById(planId, entryId);
    if (!plan || !existing) throw new Error('Movimento non trovato.');
    const safe = sanitizeTableName(plan.table_name);
    const absCents = Math.abs(Math.round(amountCents || 0));
    if (absCents <= 0) throw new Error('Inserisci un importo maggiore di 0.');

    let computedShares = {};
    if (existing.entry_type === 'charge' && plan.type !== 'loan') {
      const pList = participants.length ? participants : plan.active_member_ids;
      computedShares = splitAmountEvenly(absCents, pList, memberId || plan.payer_member_id);
    }

    this.db.run(`
      UPDATE "${safe}" SET
        entry_date = ?, period_ym = ?, amount_cents = ?, member_id = ?,
        participants_json = ?, shares_json = ?, description = ?
      WHERE id = ?
    `, [
      entryDate || existing.entry_date,
      periodYm || '',
      absCents,
      memberId || null,
      JSON.stringify(participants || []),
      JSON.stringify(computedShares),
      (description || '').trim(),
      entryId
    ]);
    this.dirty = true;
    await this.persist();
  }

  async deletePlanEntry(planId, entryId) {
    const plan = this.getPlanById(planId);
    if (!plan) return;
    const safe = sanitizeTableName(plan.table_name);
    this.db.run(`DELETE FROM "${safe}" WHERE id = ?`, [entryId]);
    this.dirty = true;
    await this.persist();
  }

  async generateMonthlyCharge(planId, ym, { customAmountCents = null, customParticipants = null, customPayerMemberId = null, customDescription = null } = {}) {
    const plan = this.getPlanById(planId);
    if (!plan || plan.type !== 'subscription') return null;
    const safe = sanitizeTableName(plan.table_name);
    const exists = this._queryOne(`SELECT id FROM "${safe}" WHERE entry_type = 'charge' AND period_ym = ?`, [ym]);
    if (exists) return null;

    const amount = customAmountCents ?? plan.monthly_amount_cents;
    const parts = customParticipants ?? plan.active_member_ids;
    const payerId = customPayerMemberId ?? plan.payer_member_id;
    const dayStr = String(plan.billing_day || 1).padStart(2, '0');
    const entryDate = `${ym}-${dayStr}`;

    return this.addPlanEntry(planId, {
      entryDate,
      entryType: 'charge',
      periodYm: ym,
      amountCents: amount,
      memberId: payerId,
      participants: parts,
      description: customDescription || `Quota mensile ${ym} (${parts.length} persone)`
    });
  }

  async autoGenerateDueCharges(todayISO = new Date().toISOString().slice(0, 10)) {
    const ym = todayISO.slice(0, 7);
    const day = parseInt(todayISO.slice(8, 10), 10);
    const created = [];
    for (const plan of this.getPlans()) {
      if (plan.type !== 'subscription') continue;
      if (!plan.monthly_amount_cents || !plan.active_member_ids.length) continue;
      if (day >= (plan.billing_day || 1)) {
        const entries = this.getPlanEntries(plan.id);
        const hasAnyCharge = entries.some(e => e.entry_type === 'charge');
        if (!hasAnyCharge) continue;
        const id = await this.generateMonthlyCharge(plan.id, ym);
        if (id) created.push({ planName: plan.name, ym });
      }
    }
    return created;
  }

  // Raggruppa saldi individuali in nuclei con finanze unite (es. Giovanni + Maria -> "Giovanni & Maria")
  _groupBalancesByHousehold(balances, defaultPayerId = null) {
    const map = new Map();
    for (const b of balances) {
      const key = getEntityKey(b.member);
      const label = getEntityLabel(b.member);
      if (!map.has(key)) {
        map.set(key, {
          key,
          label,
          color: b.member.color || '#64748b',
          members: [],
          isPayer: false,
          owedCents: 0,
          paidCents: 0,
          balanceCents: 0
        });
      }
      const g = map.get(key);
      g.members.push(b.member);
      if (b.member.id === defaultPayerId || b.isPayer) g.isPayer = true;
      g.owedCents += b.owedCents;
      g.paidCents += b.paidCents;
      g.balanceCents += b.balanceCents;
    }
    return [...map.values()];
  }

  // --- MOTORE DI CALCOLO SALDI (EVENT-SOURCED) ---
  computePlanSummary(planId) {
    const plan = this.getPlanById(planId);
    if (!plan) return null;
    const members = this.getMembers({ includeInactive: true });
    const memberMap = new Map(members.map(m => [m.id, m]));
    const entries = this.getPlanEntries(planId);

    if (plan.type === 'loan') {
      let paidCents = 0;
      let extraDebtCents = 0;
      const byEntity = new Map();
      for (const e of entries) {
        if (e.entry_type === 'payment') {
          paidCents += e.amount_cents;
          const m = memberMap.get(e.member_id);
          if (m) {
            const k = getEntityKey(m);
            const cur = byEntity.get(k) || { key: k, label: getEntityLabel(m), color: m.color, cents: 0 };
            cur.cents += e.amount_cents;
            byEntity.set(k, cur);
          }
        } else if (e.entry_type === 'charge' || e.entry_type === 'adjustment') {
          extraDebtCents += e.amount_cents;
        }
      }
      const totalTargetCents = plan.total_amount_cents + extraDebtCents;
      const remainingCents = Math.max(0, totalTargetCents - paidCents);
      const pct = totalTargetCents > 0 ? Math.min(100, Math.round((paidCents / totalTargetCents) * 1000) / 10) : 0;
      const creditor = memberMap.get(plan.creditor_member_id) || null;
      const debtor = memberMap.get(plan.debtor_member_id) || null;

      // Saldi netti per il motore multi-piano
      const groupedBalances = [];
      if (creditor && debtor && remainingCents > 0) {
        const cKey = getEntityKey(creditor);
        const dKey = getEntityKey(debtor);
        if (cKey !== dKey) {
          groupedBalances.push({
            key: cKey,
            label: getEntityLabel(creditor),
            color: creditor.color,
            members: [creditor],
            isPayer: true,
            balanceCents: +remainingCents
          });
          groupedBalances.push({
            key: dKey,
            label: getEntityLabel(debtor),
            color: debtor.color,
            members: [debtor],
            isPayer: false,
            balanceCents: -remainingCents
          });
        }
      }

      return {
        plan,
        type: 'loan',
        totalTargetCents,
        paidCents,
        remainingCents,
        progressPct: pct,
        creditor,
        debtor,
        debtorLabel: debtor ? getEntityLabel(debtor) : 'Non specificato',
        creditorLabel: creditor ? getEntityLabel(creditor) : 'Non specificato',
        paidByEntity: [...byEntity.values()],
        groupedBalances,
        entryCount: entries.length
      };
    }

    // subscription o shared
    const owed = new Map();
    const paid = new Map();
    let totalChargedCents = 0;
    const involvedIds = new Set(plan.active_member_ids || []);
    if (plan.payer_member_id) involvedIds.add(plan.payer_member_id);

    for (const e of entries) {
      if (e.entry_type === 'charge') {
        totalChargedCents += e.amount_cents;
        const payerId = e.member_id || plan.payer_member_id;
        const shares = (e.shares && Object.keys(e.shares).length)
          ? e.shares
          : splitAmountEvenly(e.amount_cents, e.participants || [], payerId);
        for (const [midStr, cents] of Object.entries(shares)) {
          const mid = parseInt(midStr, 10);
          involvedIds.add(mid);
          owed.set(mid, (owed.get(mid) || 0) + cents);
        }
        if (payerId) {
          involvedIds.add(payerId);
          paid.set(payerId, (paid.get(payerId) || 0) + e.amount_cents);
        }
      } else if (e.entry_type === 'payment') {
        if (e.member_id) {
          involvedIds.add(e.member_id);
          paid.set(e.member_id, (paid.get(e.member_id) || 0) + e.amount_cents);
        }
        if (plan.payer_member_id && e.member_id !== plan.payer_member_id) {
          paid.set(plan.payer_member_id, (paid.get(plan.payer_member_id) || 0) - e.amount_cents);
        }
      }
    }

    const balances = [...involvedIds]
      .sort((a, b) => a - b)
      .map(mid => {
        const m = memberMap.get(mid) || { id: mid, name: `#${mid}`, color: '#64748b', group_name: '' };
        const p = paid.get(mid) || 0;
        const o = owed.get(mid) || 0;
        return {
          member: m,
          isPayer: mid === plan.payer_member_id,
          owedCents: o,
          paidCents: p,
          balanceCents: p - o
        };
      });

    const groupedBalances = this._groupBalancesByHousehold(balances, plan.payer_member_id);
    const totalReceivableCents = groupedBalances
      .filter(b => b.balanceCents < 0)
      .reduce((acc, b) => acc + (-b.balanceCents), 0);

    return {
      plan,
      type: plan.type,
      totalChargedCents,
      totalReceivableCents,
      payer: memberMap.get(plan.payer_member_id) || null,
      balances,
      groupedBalances,
      transfers: computeMinimalTransfers(groupedBalances),
      entryCount: entries.length
    };
  }

  // --- CALCOLO MULTI-PIANO COMBINATO (CHI DEVE A CHI IN TOTALE) ---
  computeCombinedSummary(planIds) {
    const entityMap = new Map();
    const perPlan = [];

    for (const pid of planIds) {
      const sum = this.computePlanSummary(pid);
      if (!sum) continue;
      perPlan.push(sum);
      for (const gb of (sum.groupedBalances || [])) {
        if (!entityMap.has(gb.key)) {
          entityMap.set(gb.key, {
            key: gb.key,
            label: gb.label,
            color: gb.color,
            balanceCents: 0,
            byPlan: []
          });
        }
        const ent = entityMap.get(gb.key);
        ent.balanceCents += gb.balanceCents;
        if (gb.balanceCents !== 0) {
          ent.byPlan.push({
            planId: sum.plan.id,
            planName: sum.plan.name,
            planIcon: sum.plan.icon,
            cents: gb.balanceCents
          });
        }
      }
    }

    const entities = [...entityMap.values()].sort((a, b) => b.balanceCents - a.balanceCents);
    const transfers = computeMinimalTransfers(entities);
    return { entities, transfers, perPlan };
  }

  // Preset pronto in 1 click: Google AI Pro (5 TB) Giu–Nov 2026
  // Giu–Ott diviso in 3 (Alessandro, Giovanni, Maria), 1 mese intero (21,99 €) pagato da Giovanni & Maria,
  // Novembre diviso in 4 (+ Jennifer). Finanze di Giovanni & Maria sommate automaticamente!
  async seedGoogleAiProPreset() {
    const members = this.getMembers({ includeInactive: true });
    const byName = (re) => members.find(m => re.test(m.name))?.id;
    const ale = byName(/alessandro/i) || members[0]?.id;
    const gio = byName(/giovanni|pap/i) || members[1]?.id;
    const mar = byName(/maria|mamm/i) || members[2]?.id;
    const jen = byName(/jennifer|sorell/i) || members[3]?.id;

    const plan = await this.createPlan({
      name: 'Google AI Pro (5 TB)',
      type: 'subscription',
      icon: '🤖',
      payerMemberId: ale,
      monthlyAmountCents: 2199,
      billingDay: 25,
      activeMemberIds: [ale, gio, mar, jen].filter(Boolean),
      notes: 'Abbonamento Google One AI Pro 5 TB (21,99 €/mese, rinnovo il 25). Giu–Ott in 3, da Nov in 4. 1 mese intero (21,99 €) pagato da Giovanni & Maria.'
    });

    const three = [ale, gio, mar].filter(Boolean);
    const four = [ale, gio, mar, jen].filter(Boolean);

    // Giu, Ago, Set, Ott pagati da Alessandro; Luglio (1 mese intero) pagato da Giovanni & Maria al posto di Alessandro
    await this.generateMonthlyCharge(plan.id, '2026-06', { customAmountCents: 2199, customParticipants: three, customPayerMemberId: ale });
    await this.generateMonthlyCharge(plan.id, '2026-07', {
      customAmountCents: 2199,
      customParticipants: three,
      customPayerMemberId: gio,
      customDescription: 'Quota mensile 2026-07 — pagata interamente da Giovanni & Maria (21,99 €)'
    });
    await this.generateMonthlyCharge(plan.id, '2026-08', { customAmountCents: 2199, customParticipants: three, customPayerMemberId: ale });
    await this.generateMonthlyCharge(plan.id, '2026-09', { customAmountCents: 2199, customParticipants: three, customPayerMemberId: ale });
    await this.generateMonthlyCharge(plan.id, '2026-10', { customAmountCents: 2199, customParticipants: three, customPayerMemberId: ale });
    await this.generateMonthlyCharge(plan.id, '2026-11', { customAmountCents: 2199, customParticipants: four, customPayerMemberId: ale });

    return plan;
  }
}
