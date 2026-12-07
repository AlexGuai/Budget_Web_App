// Parser & Exporter 100% retrocompatibile con i file .bud, basedata.dat e Categ.dat di EuroBudget (2001-2027+)
// Usa aritmetica in centesimi interi (Math.round(val * 100)) per eliminare gli errori floating-point.

export function eurosToCents(val) {
  const num = typeof val === 'number' ? val : parseFloat(String(val).replace(',', '.'));
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

export function centsToEuros(cents) {
  return (cents / 100).toFixed(2);
}

export function formatEuroIT(cents) {
  const val = cents / 100;
  return val.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
}

export async function readFileAsCP1252(file) {
  const buf = await file.arrayBuffer();
  const decoder = new TextDecoder('windows-1252');
  return decoder.decode(buf);
}

export function parseCategDat(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length === 0) return [];
  const count = parseInt(lines[0].trim(), 10);
  const cats = [];
  for (let i = 1; i < lines.length && cats.length < (isNaN(count) ? 9999 : count); i++) {
    const c = lines[i].trim();
    if (c) cats.push(c);
  }
  return cats;
}

export function parseBasedataDat(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let idx = 0;
  while (idx < lines.length && !lines[idx].trim()) idx++;
  if (idx >= lines.length) return [];
  const numAccounts = parseInt(lines[idx++].trim(), 10);
  const accounts = [];

  for (let a = 0; a < numAccounts && idx < lines.length; a++) {
    const hdr = lines[idx++].trim();
    const commaPos = hdr.indexOf(',');
    const id = parseInt(hdr.slice(0, commaPos), 10);
    const name = hdr.slice(commaPos + 1).trim();

    const openedRaw = (lines[idx++] || 'nil').trim();
    const closedRaw = (lines[idx++] || 'nil').trim();
    const openedDate = openedRaw === 'nil' || !openedRaw ? null : formatCompactDate(openedRaw);
    const closedDate = closedRaw === 'nil' || !closedRaw ? null : formatCompactDate(closedRaw);

    const countsLine = (lines[idx++] || '0,0').trim();
    const [nNotes, nYears] = countsLine.split(',').map(x => parseInt(x.trim(), 10) || 0);

    const noteLines = [];
    for (let n = 0; n < nNotes && idx < lines.length; n++) {
      noteLines.push(lines[idx++]);
    }

    const yearlyBalances = {};
    for (let y = 0; y < nYears && idx < lines.length; y++) {
      const yLine = lines[idx++].trim();
      if (!yLine) continue;
      const [yrStr, balStr] = yLine.split(',');
      const yr = parseInt(yrStr, 10);
      if (!isNaN(yr)) {
        yearlyBalances[yr] = eurosToCents(balStr);
      }
    }

    accounts.push({
      id,
      name,
      openedDate,
      closedDate,
      notes: noteLines.join('\n').trim(),
      yearlyBalances,
      visible: true
    });
  }
  return accounts;
}

function formatCompactDate(d) {
  const s = String(d).trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  return s;
}

export function parseBudFile(text, yearHint = null) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const transactions = [];
  const dailyNotes = [];
  const errors = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) { i++; continue; }

    const hp = line.split(',');
    if (hp.length === 3 && /^\d{8}$/.test(hp[0])) {
      const dstr = hp[0];
      const dateISO = `${dstr.slice(0, 4)}-${dstr.slice(4, 6)}-${dstr.slice(6, 8)}`;
      const ntx = parseInt(hp[1], 10) || 0;
      const nnotes = parseInt(hp[2], 10) || 0;
      i++;

      for (let k = 0; k < ntx && i < lines.length; k++) {
        const tl = lines[i++];
        try {
          const c1 = tl.indexOf(',');
          const c2 = tl.indexOf(',', c1 + 1);
          const seq = parseInt(tl.slice(0, c1), 10);
          const amountCents = eurosToCents(tl.slice(c1 + 1, c2));
          const rest = tl.slice(c2 + 1);
          const tparts = rest.split('\t,');
          if (tparts.length !== 3) {
            errors.push({ line: tl, reason: 'Formato tab non valido' });
            continue;
          }
          const description = tparts[0].trim();
          const category = tparts[1].trim();
          const tail = tparts[2].split(',');
          const fromAccountId = parseInt(tail[0], 10) || 0;
          const toAccountId = parseInt(tail[1], 10) || 0;
          const linkedDateRaw = (tail[2] || '0').trim();
          const linkedDate = /^\d{8}$/.test(linkedDateRaw) ? formatCompactDate(linkedDateRaw) : null;
          const linkedSeq = parseInt(tail[3], 10) || 0;

          transactions.push({
            date: dateISO,
            seq,
            amountCents,
            description,
            category,
            fromAccountId,
            toAccountId,
            linkedDate,
            linkedSeq
          });
        } catch (err) {
          errors.push({ line: tl, reason: err.message });
        }
      }

      if (nnotes > 0) {
        const noteLines = [];
        for (let n = 0; n < nnotes && i < lines.length; n++) {
          noteLines.push(lines[i++]);
        }
        const content = noteLines.join('\n').trim();
        if (content) {
          dailyNotes.push({ date: dateISO, content });
        }
      }
    } else {
      errors.push({ line, reason: 'Intestazione giorno non riconosciuta' });
      i++;
    }
  }

  return { transactions, dailyNotes, errors };
}

// --- EXPORTERS (100% compatibili con BUDGET_2023.exe / NEW_BUDGET_2026.exe) ---

export function exportCategDat(categories) {
  const sorted = [...categories].sort((a, b) => a.localeCompare(b, 'it'));
  return `${sorted.length}\r\n` + sorted.join('\r\n') + '\r\n';
}

export function exportBasedataDat(accounts, yearlyBalancesMap, minYear = 2001, maxYear = 2028) {
  const lines = [String(accounts.length)];
  const sortedAcc = [...accounts].sort((a, b) => a.id - b.id);
  for (const acc of sortedAcc) {
    lines.push(`${acc.id},${acc.name}`);
    lines.push(acc.openedDate ? acc.openedDate.replace(/-/g, '') : 'nil');
    lines.push(acc.closedDate ? acc.closedDate.replace(/-/g, '') : 'nil');
    const noteLines = acc.notes ? acc.notes.replace(/\r\n/g, '\n').split('\n') : [];
    const years = [];
    for (let y = minYear; y <= maxYear; y++) years.push(y);
    lines.push(`${noteLines.length},${years.length}`);
    for (const nl of noteLines) lines.push(nl);
    for (const y of years) {
      const c = yearlyBalancesMap[acc.id]?.[y] ?? 0;
      lines.push(`${y},${centsToEuros(c)}`);
    }
  }
  return lines.join('\r\n') + '\r\n';
}

export function exportYearBudFile(year, transactions, notesByDate) {
  const byDate = new Map();
  for (const tx of transactions) {
    if (!tx.date.startsWith(String(year))) continue;
    if (!byDate.has(tx.date)) byDate.set(tx.date, []);
    byDate.get(tx.date).push(tx);
  }
  for (const [d, content] of Object.entries(notesByDate)) {
    if (d.startsWith(String(year)) && content && content.trim()) {
      if (!byDate.has(d)) byDate.set(d, []);
    }
  }

  const dates = [...byDate.keys()].sort();
  const out = [];
  for (const d of dates) {
    const txs = byDate.get(d).sort((a, b) => a.seq - b.seq);
    const noteStr = notesByDate[d] ? notesByDate[d].replace(/\r\n/g, '\n').trim() : '';
    const noteLines = noteStr ? noteStr.split('\n') : [];
    out.push(`${d.replace(/-/g, '')},${txs.length},${noteLines.length}`);
    txs.forEach((tx, idx) => {
      const sign = tx.amountCents >= 0 ? '+' : '';
      const amtStr = sign + centsToEuros(tx.amountCents);
      const lDate = tx.linkedDate ? tx.linkedDate.replace(/-/g, '') : '0';
      const lSeq = tx.linkedSeq || 0;
      out.push(`${idx + 1},${amtStr},${tx.description}\t,${tx.category}\t,${tx.fromAccountId},${tx.toAccountId},${lDate},${lSeq}`);
    });
    for (const nl of noteLines) out.push(nl);
  }
  return out.join('\r\n') + (out.length ? '\r\n' : '');
}
