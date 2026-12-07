# 💶 EuroBudget Web 2026 — Famiglia Guaitini

Web App moderna (PWA) nata dallo studio di `budget_2023` (repository originale) e `newBUDGET_2026`, con **database SQLite reale nel browser**, **zero errori di arrotondamento** (importi in centesimi interi), **100% retrocompatibilità con i file `.bud` / `basedata.dat` / `Categ.dat`**, **stesse scorciatoie da tastiera** e **sincronizzazione sicura con Google Drive (OAuth2 + blocco anti-conflitto)**.

---

## 🚀 Avvio rapido (zero installazioni su Windows)

1. Apri PowerShell nella cartella del progetto ed esegui:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\start_server.ps1
   ```
2. Apri il browser su **`http://localhost:8080`**.
3. Vai nella scheda **☁️ Drive & Import/Export** → clicca **📂 Importa Cartella .BUD (2001–2027)** e seleziona la cartella `budget` di tuo babbo.
   * In ~1 secondo importa tutti i **26 anni (42.224 movimenti + 473 giorni di note)** nel database SQLite locale (salvato automaticamente in IndexedDB, funziona anche offline!).

---

## 🐛 Errori risolti rispetto a `budget_2023` e `newBUDGET_2026`

1. **Aritmetica in virgola mobile (`double`/`float`):** sostituito con **centesimi interi (`INTEGER`)** in SQLite → quadratura garantita al centesimo su decenni di dati.
2. **Conflitti Google Drive offline (`basedata(1).bk4`):** il salvataggio su Drive controlla `modifiedTime` prima di scrivere; se un altro familiare ha modificato il DB nel frattempo, blocca la sovrascrittura e chiede conferma.
3. **Caratteri accentati e codifica CP1252:** lettura e scrittura Windows-1252 pulita senza troncamenti di `sscanf`.
4. **Cancellazione giroconti / addebiti VISA:** cancellando una riga di giroconto viene eliminata atomicamente anche la riga gemella in transazione SQLite (`BEGIN ... COMMIT`).
5. **Link documenti Google Drive:** ogni movimento supporta un campo opzionale per collegare direttamente lo scontrino o la bolletta PDF salvata in `Famiglia_Archivio`.

---

## 🔐 Configurare Google Drive Sync (OAuth2 gratuito e blindato per la famiglia)

La cartella di destinazione è già preimpostata su **`Famiglia_Archivio/02_Finanze_e_Pagamenti`** (`17TgbyfI32Qs9P3btEDNlw638t-EgnE9p`). Per attivare il pulsante **Accedi con Google**:

1. Vai su [console.cloud.google.com](https://console.cloud.google.com/) e crea un nuovo progetto gratuito (es. `EuroBudget-Famiglia`).
2. Abilita **Google Drive API** (*API e servizi → Libreria*).
3. Configura la **Schermata consenso OAuth** scegliendo **Esterno** in modalità **Test** e aggiungi come **Utenti di test** **solo le email Google della tua famiglia** (così nessun estraneo al mondo potrà mai accedere all'app!).
4. Vai in **Credenziali → Crea credenziali → ID client OAuth → Applicazione web** e aggiungi tra le **Origini JavaScript autorizzate**:
   * `http://localhost:8080`
   * *(ed eventualmente l'URL GitHub Pages se la pubblichi lì in futuro)*
5. Copia il **Client ID** (`....apps.googleusercontent.com`) e incollalo nella scheda **☁️ Drive & Import/Export** dell'app → clicca **Salva Config** → **Accedi con Google**.

---

## 📝 Configurare Notion Sync (3 passaggi)

Gli ID della pagina **[📊 Bilancio & Storico Spese Famiglia](https://app.notion.com/p/42fac474f00f8190a9e3f88bdf0697b9?pvs=204)** e del database **[💶 Pagamenti, Scadenze & Documenti](https://app.notion.com/p/42dac474f00f81a88d42feaabffab236)** sono **già precompilati** nell'app!

1. Vai su [notion.so/my-integrations](https://www.notion.so/my-integrations) → **New integration** → dai un nome (es. `EuroBudget Web`), associala al tuo workspace e copia il **Secret Token** (`ntn_...`).
2. Apri **[🏠 Hub Famiglia](https://app.notion.com/p/42dac474f00f812fbf67cabf9ec0c21a?pvs=204)** su Notion → clicca sui **`...`** in alto a destra → **Connections (Connessioni)** → collega `EuroBudget Web`.
3. Incolla il token nella scheda **☁️ Drive & Import/Export → Notion Sync** della Web App e clicca **Salva Config Notion**. Da quel momento funzionano sia **🔄 Aggiorna Bilancio su Notion** sia **📤 Invia a Notion** su ogni singolo movimento!

---

## 📱 Uso da Smartphone (Android & iPhone)

* Interfaccia adattata automaticamente a smartphone con **barra di navigazione fissa in basso**, tastierino numerico automatico sul campo importo, pulsanti comodi per il pollice e nessun auto-zoom su iOS.
* Su telefono puoi aprirla da browser e toccare **"Aggiungi a schermata Home"** (PWA) per usarla come una vera app.

---

## ⌨️ Scorciatoie da tastiera supportate

Premi il pulsante **⌨️ Scorciatoie** in alto a destra dentro l'app per consultarle in ogni momento (`Ctrl+E` Entrata, `Ctrl+R` Uscita, `Ctrl+D` Importo, `Ctrl+S` Scrivi, `Ctrl+↑/↓` Giorno prec/succ, `Ctrl+Invio` Copia, `Ctrl+Alt+Invio` Modifica veloce, `Ctrl+Canc` Cancella, `Ctrl+K` Calcoli, `F1–F4` Lire↔Euro, `F5–F9` Visibilità risorse).
