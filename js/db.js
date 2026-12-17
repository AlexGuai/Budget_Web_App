// Motore SQLite (via sql.js WebAssembly) + persistenza locale IndexedDB
// Tutti gli importi sono in centesimi interi (INTEGER) per precisione contabile al 100%.

const IDB_NAME = 'EuroBudgetWebDB';
const IDB_STORE = 'sqlite_blobs';
const IDB_KEY = 'current_db';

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

export class BudgetDatabase {
  constructor() {
    this.SQL = null;
    this.db = null;
  }

  async init() {
    if (!window.initSqlJs) {
      throw new Error('sql.js non caricato. Verifica la connessione o i file locali.');
    }
    this.SQL = await window.initSqlJs({
      locateFile: (file) => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/${file}`
    });

    const saved = await loadBlobFromIDB();
    if (saved) {
      this.db = new this.SQL.Database(new Uint8Array(saved));
      this._ensureSchema();
      return { restoredFromCache: true };
    }

    this.db = new this.SQL.Database();
    this._ensureSchema();
    return { restoredFromCache: false };
  }

  _ensureSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        opened_date TEXT,
        closed_date TEXT,
        notes TEXT DEFAULT '',
        visible INTEGER DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS yearly_snapshots (
        account_id INTEGER NOT NULL,
        year INTEGER NOT NULL,
        opening_balance_cents INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, year)
      );

      CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 1,
        amount_cents INTEGER NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        from_account_id INTEGER NOT NULL DEFAULT 0,
        to_account_id INTEGER NOT NULL DEFAULT 0,
        linked_date TEXT,
        linked_seq INTEGER DEFAULT 0,
        pair_id TEXT,
        receipt_url TEXT DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
      CREATE INDEX IF NOT EXISTS idx_tx_cat ON transactions(category);
      CREATE INDEX IF NOT EXISTS idx_tx_from ON transactions(from_account_id);
      CREATE INDEX IF NOT EXISTS idx_tx_to ON transactions(to_account_id);

      CREATE TABLE IF NOT EXISTS daily_notes (
        date TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);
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
    await this.persist();
  }

  async importLegacyBundle({ accounts, categories, transactions, dailyNotes }) {
    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run('DELETE FROM transactions; DELETE FROM daily_notes; DELETE FROM yearly_snapshots; DELETE FROM accounts; DELETE FROM categories;');

      const insAcc = this.db.prepare('INSERT INTO accounts (id, name, opened_date, closed_date, notes, visible) VALUES (?, ?, ?, ?, ?, ?)');
      const insSnap = this.db.prepare('INSERT OR REPLACE INTO yearly_snapshots (account_id, year, opening_balance_cents) VALUES (?, ?, ?)');
      for (const a of accounts) {
        insAcc.run([a.id, a.name, a.openedDate || null, a.closedDate || null, a.notes || '', a.visible ? 1 : 0]);
        for (const [yr, cents] of Object.entries(a.yearlyBalances || {})) {
          insSnap.run([a.id, parseInt(yr, 10), cents]);
        }
      }
      insAcc.free();
      insSnap.free();

      const catSet = new Set(categories);
      for (const tx of transactions) {
        if (tx.category) catSet.add(tx.category);
      }
      const insCat = this.db.prepare('INSERT OR IGNORE INTO categories (name) VALUES (?)');
      for (const c of [...catSet].sort((a, b) => a.localeCompare(b, 'it'))) {
        insCat.run([c]);
      }
      insCat.free();

      const insTx = this.db.prepare(`
        INSERT INTO transactions (date, seq, amount_cents, description, category, from_account_id, to_account_id, linked_date, linked_seq, pair_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const tx of transactions) {
        insTx.run([
          tx.date, tx.seq, tx.amountCents, tx.description, tx.category,
          tx.fromAccountId, tx.toAccountId, tx.linkedDate || null, tx.linkedSeq || 0, null
        ]);
      }
      insTx.free();

      const insNote = this.db.prepare('INSERT OR REPLACE INTO daily_notes (date, content) VALUES (?, ?)');
      for (const n of dailyNotes) {
        insNote.run([n.date, n.content]);
      }
      insNote.free();

      this.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_import', ?)", [new Date().toISOString()]);
      this.db.run('COMMIT;');
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
    await this.persist();
  }

  _queryAll(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  }

  _queryOne(sql, params = []) {
    const rows = this._queryAll(sql, params);
    return rows[0] || null;
  }

  getStats() {
    const tx = this._queryOne('SELECT COUNT(*) as c, MIN(date) as minD, MAX(date) as maxD FROM transactions');
    const acc = this._queryOne('SELECT COUNT(*) as c FROM accounts');
    const cat = this._queryOne('SELECT COUNT(*) as c FROM categories');
    const notes = this._queryOne('SELECT COUNT(*) as c FROM daily_notes');
    return {
      txCount: tx?.c || 0,
      minDate: tx?.minD || null,
      maxDate: tx?.maxD || null,
      accountCount: acc?.c || 0,
      categoryCount: cat?.c || 0,
      noteCount: notes?.c || 0
    };
  }

  getAccounts() {
    return this._queryAll('SELECT * FROM accounts ORDER BY id ASC');
  }

  getCategories() {
    return this._queryAll('SELECT name FROM categories ORDER BY name COLLATE NOCASE ASC').map(r => r.name);
  }

  async addCategoryIfMissing(name) {
    const clean = name.trim();
    if (!clean) return;
    this.db.run('INSERT OR IGNORE INTO categories (name) VALUES (?)', [clean]);
  }

  async setAccountsVisibility(visibleIds) {
    const set = new Set(visibleIds);
    const accs = this.getAccounts();
    this.db.run('BEGIN TRANSACTION;');
    for (const a of accs) {
      this.db.run('UPDATE accounts SET visible = ? WHERE id = ?', [set.has(a.id) ? 1 : 0, a.id]);
    }
    this.db.run('COMMIT;');
    await this.persist();
  }

  async upsertAccount({ id, name, openedDate, closedDate, notes }) {
    if (id) {
      this.db.run(
        'UPDATE accounts SET name=?, opened_date=?, closed_date=?, notes=? WHERE id=?',
        [name.trim(), openedDate || null, closedDate || null, notes || '', id]
      );
    } else {
      const maxRow = this._queryOne('SELECT COALESCE(MAX(id), 0) as m FROM accounts');
      const newId = (maxRow?.m || 0) + 1;
      this.db.run(
        'INSERT INTO accounts (id, name, opened_date, closed_date, notes, visible) VALUES (?, ?, ?, ?, ?, 1)',
        [newId, name.trim(), openedDate || null, closedDate || null, notes || '']
      );
      id = newId;
    }
    await this.persist();
    return id;
  }

  async setYearlyOpeningBalance(accountId, year, cents) {
    this.db.run(
      'INSERT OR REPLACE INTO yearly_snapshots (account_id, year, opening_balance_cents) VALUES (?, ?, ?)',
      [accountId, year, cents]
    );
    await this.persist();
  }

  getYearlySnapshots(accountId) {
    return this._queryAll('SELECT year, opening_balance_cents FROM yearly_snapshots WHERE account_id=? ORDER BY year ASC', [accountId]);
  }

  async deleteAccount(accountId) {
    const used = this._queryOne(
      'SELECT COUNT(*) as c FROM transactions WHERE from_account_id=? OR to_account_id=?',
      [accountId, accountId]
    );
    if (used && used.c > 0) {
      throw new Error(`Impossibile eliminare: il conto ha ${used.c} movimenti collegati. Puoi invece impostare una data di chiusura.`);
    }
    this.db.run('DELETE FROM yearly_snapshots WHERE account_id=?', [accountId]);
    this.db.run('DELETE FROM accounts WHERE id=?', [accountId]);
    await this.persist();
  }

  getDayTransactions(dateISO) {
    return this._queryAll(
      'SELECT * FROM transactions WHERE date = ? ORDER BY seq ASC, id ASC',
      [dateISO]
    );
  }

  getDayNote(dateISO) {
    const r = this._queryOne('SELECT content FROM daily_notes WHERE date = ?', [dateISO]);
    return r ? r.content : '';
  }

  async saveDayNote(dateISO, content) {
    const clean = (content || '').trim();
    if (!clean) {
      this.db.run('DELETE FROM daily_notes WHERE date = ?', [dateISO]);
    } else {
      this.db.run('INSERT OR REPLACE INTO daily_notes (date, content) VALUES (?, ?)', [dateISO, clean]);
    }
    await this.persist();
  }

  _nextSeqForDate(dateISO) {
    const r = this._queryOne('SELECT COALESCE(MAX(seq), 0) as m FROM transactions WHERE date = ?', [dateISO]);
    return (r?.m || 0) + 1;
  }

  // Aggiunge entrata, uscita o giroconto (doppia registrazione anche con date diverse!)
  async addTransaction({ amountCents, description, category, fromAccountId, toAccountId, outDate, inDate, receiptUrl = '' }) {
    const absCents = Math.abs(Math.round(amountCents));
    if (absCents <= 0) throw new Error('Inserisci un importo maggiore di 0.');
    if (!fromAccountId && !toAccountId) throw new Error('Seleziona almeno un conto (Entra in o Esce da).');

    await this.addCategoryIfMissing(category || 'Varie');
    const cleanCat = (category || 'Varie').trim();
    const cleanDesc = (description || '').trim() || cleanCat;

    let insertedId = null;
    this.db.run('BEGIN TRANSACTION;');
    try {
      if (fromAccountId > 0 && toAccountId > 0) {
        // Giroconto / Addebito carta -> coppia di movimenti
        const dOut = outDate || inDate;
        const dIn = inDate || outDate;
        const seqOut = this._nextSeqForDate(dOut);
        const seqIn = dOut === dIn ? seqOut + 1 : this._nextSeqForDate(dIn);
        const pairId = 'P' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

        this.db.run(`
          INSERT INTO transactions (date, seq, amount_cents, description, category, from_account_id, to_account_id, linked_date, linked_seq, pair_id, receipt_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [dOut, seqOut, -absCents, cleanDesc, cleanCat, fromAccountId, toAccountId, dIn, seqIn, pairId, receiptUrl]);

        this.db.run(`
          INSERT INTO transactions (date, seq, amount_cents, description, category, from_account_id, to_account_id, linked_date, linked_seq, pair_id, receipt_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [dIn, seqIn, +absCents, cleanDesc, cleanCat, fromAccountId, toAccountId, dOut, seqOut, pairId, receiptUrl]);
        insertedId = this._queryOne('SELECT last_insert_rowid() as id')?.id || null;
      } else if (fromAccountId > 0) {
        // Uscita
        const seq = this._nextSeqForDate(outDate);
        this.db.run(`
          INSERT INTO transactions (date, seq, amount_cents, description, category, from_account_id, to_account_id, linked_date, linked_seq, pair_id, receipt_url)
          VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?)
        `, [outDate, seq, -absCents, cleanDesc, cleanCat, fromAccountId, receiptUrl]);
        insertedId = this._queryOne('SELECT last_insert_rowid() as id')?.id || null;
      } else {
        // Entrata
        const seq = this._nextSeqForDate(inDate);
        this.db.run(`
          INSERT INTO transactions (date, seq, amount_cents, description, category, from_account_id, to_account_id, linked_date, linked_seq, pair_id, receipt_url)
          VALUES (?, ?, ?, ?, ?, 0, ?, NULL, 0, NULL, ?)
        `, [inDate, seq, +absCents, cleanDesc, cleanCat, toAccountId, receiptUrl]);
        insertedId = this._queryOne('SELECT last_insert_rowid() as id')?.id || null;
      }
      this.db.run('COMMIT;');
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
    await this.persist();
    return { id: insertedId };
  }

  async deleteTransaction(txId) {
    const tx = this._queryOne('SELECT * FROM transactions WHERE id = ?', [txId]);
    if (!tx) return;

    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run('DELETE FROM transactions WHERE id = ?', [txId]);
      // Se è un giroconto collegato, cancella anche il gemello!
      if (tx.pair_id) {
        this.db.run('DELETE FROM transactions WHERE pair_id = ?', [tx.pair_id]);
      } else if (tx.from_account_id > 0 && tx.to_account_id > 0 && tx.linked_date && tx.linked_seq) {
        this.db.run(
          'DELETE FROM transactions WHERE date = ? AND seq = ? AND from_account_id = ? AND to_account_id = ? AND amount_cents = ?',
          [tx.linked_date, tx.linked_seq, tx.from_account_id, tx.to_account_id, -tx.amount_cents]
        );
      }
      this.db.run('COMMIT;');
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
    await this.persist();
  }

  // Calcola saldo inizio anno per un conto (usa snapshot se presente, altrimenti somma storica!)
  getAccountOpeningBalanceForYear(accountId, year) {
    const snap = this._queryOne(
      'SELECT opening_balance_cents FROM yearly_snapshots WHERE account_id = ? AND year = ?',
      [accountId, year]
    );
    if (snap) return snap.opening_balance_cents;

    // Fallback: trova lo snapshot più vicino precedente e somma i movimenti intermedi
    const prevSnap = this._queryOne(
      'SELECT year, opening_balance_cents FROM yearly_snapshots WHERE account_id = ? AND year < ? ORDER BY year DESC LIMIT 1',
      [accountId, year]
    );
    const startYear = prevSnap ? prevSnap.year : 1900;
    let bal = prevSnap ? prevSnap.opening_balance_cents : 0;
    const delta = this._queryOne(`
      SELECT COALESCE(SUM(
        CASE
          WHEN amount_cents < 0 AND from_account_id = ? THEN amount_cents
          WHEN amount_cents > 0 AND to_account_id = ? THEN amount_cents
          ELSE 0
        END
      ), 0) as d
      FROM transactions
      WHERE date >= ? AND date < ?
    `, [accountId, accountId, `${startYear}-01-01`, `${year}-01-01`]);
    return bal + (delta?.d || 0);
  }

  // Tutti i 20 indicatori originali di EuroBudget (Saldo/Entrate/Uscite/Guadagno su 5 orizzonti)
  // accountId = 0 => TOTALE di tutti i conti (escludendo i giroconti interni da Entrate/Uscite!)
  computePeriodMetrics(dateISO, accountId = 0) {
    const year = parseInt(dateISO.slice(0, 4), 10);
    const month = dateISO.slice(5, 7);
    const startYear = `${year}-01-01`;
    const endYear = `${year}-12-31`;
    const startMonth = `${year}-${month}-01`;
    const endMonth = `${year}-${month}-31`;

    const accs = accountId === 0 ? this.getAccounts() : [{ id: accountId }];
    let saldoInAnno = 0;
    for (const a of accs) {
      saldoInAnno += this.getAccountOpeningBalanceForYear(a.id, year);
    }

    const txs = this._queryAll(
      'SELECT date, amount_cents, from_account_id, to_account_id FROM transactions WHERE date >= ? AND date <= ?',
      [startYear, endYear]
    );

    let entIniAnno = 0, uscIniAnno = 0;
    let entIniMese = 0, uscIniMese = 0;
    let entOggi = 0, uscOggi = 0;
    let entFinMese = 0, uscFinMese = 0;
    let entFinAnno = 0, uscFinAnno = 0;
    let deltaBeforeMonth = 0;

    for (const t of txs) {
      let eff = 0;
      if (accountId === 0) {
        // Escludi giroconti interni per il totale famiglia
        if (t.from_account_id > 0 && t.to_account_id > 0) continue;
        eff = t.amount_cents;
      } else {
        if (t.amount_cents < 0 && t.from_account_id === accountId) eff = t.amount_cents;
        else if (t.amount_cents > 0 && t.to_account_id === accountId) eff = t.amount_cents;
        else continue;
      }

      const inc = eff > 0 ? eff : 0;
      const exp = eff < 0 ? -eff : 0;

      entFinAnno += inc; uscFinAnno += exp;
      if (t.date < startMonth) deltaBeforeMonth += eff;
      if (t.date <= dateISO) { entIniAnno += inc; uscIniAnno += exp; }
      if (t.date >= startMonth && t.date <= endMonth) {
        entFinMese += inc; uscFinMese += exp;
        if (t.date <= dateISO) { entIniMese += inc; uscIniMese += exp; }
      }
      if (t.date === dateISO) { entOggi += inc; uscOggi += exp; }
    }

    const saldoIniMese = saldoInAnno + deltaBeforeMonth;
    const saldoOggi = saldoInAnno + (entIniAnno - uscIniAnno);
    const saldoFinMese = saldoIniMese + (entFinMese - uscFinMese);
    const saldoFinAnno = saldoInAnno + (entFinAnno - uscFinAnno);

    return {
      saldoInAnno,
      saldoIniMese,
      saldoOggi,
      saldoFinMese,
      saldoFinAnno,
      entIniAnno,
      entIniMese,
      entOggi,
      entFinMese,
      entFinAnno,
      uscIniAnno,
      uscIniMese,
      uscOggi,
      uscFinMese,
      uscFinAnno,
      gainIniAnno: entIniAnno - uscIniAnno,
      gainIniMese: entIniMese - uscIniMese,
      gainOggi: entOggi - uscOggi,
      gainFinMese: entFinMese - uscFinMese,
      gainFinAnno: entFinAnno - uscFinAnno
    };
  }

  // Motore Finestra Calcoli (COMPUTE)
  runComputeQuery({ fromDate, toDate, accountId = 0, category = '', search = '', excludeTransfers = true }) {
    const conds = ['date >= ?', 'date <= ?'];
    const params = [fromDate, toDate];

    if (category) {
      conds.push('category = ?');
      params.push(category);
    }
    if (search && search.trim()) {
      conds.push('(description LIKE ? OR category LIKE ?)');
      const pat = `%${search.trim()}%`;
      params.push(pat, pat);
    }

    const rows = this._queryAll(
      `SELECT * FROM transactions WHERE ${conds.join(' AND ')} ORDER BY date ASC, seq ASC`,
      params
    );

    const accMap = new Map(this.getAccounts().map(a => [a.id, a.name]));
    const grouped = new Map();
    const monthly = new Map();
    let totInc = 0, totExp = 0;

    for (const r of rows) {
      const isXfer = r.from_account_id > 0 && r.to_account_id > 0;
      if (accountId === 0 && excludeTransfers && isXfer) continue;

      let eff = 0;
      let accIdUsed = 0;
      if (accountId === 0) {
        eff = r.amount_cents;
        accIdUsed = r.amount_cents < 0 ? r.from_account_id : r.to_account_id;
      } else {
        if (r.amount_cents < 0 && r.from_account_id === accountId) { eff = r.amount_cents; accIdUsed = accountId; }
        else if (r.amount_cents > 0 && r.to_account_id === accountId) { eff = r.amount_cents; accIdUsed = accountId; }
        else continue;
      }

      const inc = eff > 0 ? eff : 0;
      const exp = eff < 0 ? -eff : 0;
      totInc += inc;
      totExp += exp;

      const key = `${accountId === 0 ? 'TUTTI' : accIdUsed}||${r.category}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          accountName: accountId === 0 ? 'Tutte le risorse' : (accMap.get(accIdUsed) || `#${accIdUsed}`),
          category: r.category,
          incomeCents: 0,
          expenseCents: 0,
          gainCents: 0,
          count: 0
        });
      }
      const g = grouped.get(key);
      g.incomeCents += inc;
      g.expenseCents += exp;
      g.gainCents += eff;
      g.count++;

      const ym = r.date.slice(0, 7);
      if (!monthly.has(ym)) monthly.set(ym, { ym, incomeCents: 0, expenseCents: 0 });
      const m = monthly.get(ym);
      m.incomeCents += inc;
      m.expenseCents += exp;
    }

    return {
      rows: [...grouped.values()],
      monthly: [...monthly.values()].sort((a, b) => a.ym.localeCompare(b.ym)),
      totalIncomeCents: totInc,
      totalExpenseCents: totExp,
      totalGainCents: totInc - totExp,
      matchedTransactions: rows
    };
  }

  getAllTransactionsForExport() {
    return this._queryAll('SELECT * FROM transactions ORDER BY date ASC, seq ASC');
  }

  getAllNotesMap() {
    const map = {};
    for (const r of this._queryAll('SELECT date, content FROM daily_notes')) {
      map[r.date] = r.content;
    }
    return map;
  }

  getAllYearlySnapshotsMap() {
    const map = {};
    for (const r of this._queryAll('SELECT account_id, year, opening_balance_cents FROM yearly_snapshots')) {
      if (!map[r.account_id]) map[r.account_id] = {};
      map[r.account_id][r.year] = r.opening_balance_cents;
    }
    return map;
  }
}
