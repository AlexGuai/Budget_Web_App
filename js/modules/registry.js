// Registry modulare dell'app Famiglia Guaitini.
// Per aggiungere un nuovo modulo casa in futuro (es. Utenze, Turni, Manutenzioni):
// basta aggiungere un file in js/modules/ e registrarlo qui!

export const APP_MODULES = [
  {
    id: 'budget',
    name: 'Bilancio',
    icon: '💶',
    subtitle: 'EuroBudget 2001–2026',
    defaultView: 'day',
    views: [
      { id: 'day', label: '📅 Conti del Giorno' },
      { id: 'compute', label: '📊 Calcoli & Grafici', kbd: 'Ctrl+K' },
      { id: 'base', label: '🏦 Dati di Base' },
      { id: 'sync', label: '☁️ Drive & Sync' }
    ]
  },
  {
    id: 'plans',
    name: 'Conti Famiglia',
    icon: '🤝',
    subtitle: 'Abbonamenti & Prestiti',
    defaultView: 'plans',
    views: [
      { id: 'plans', label: '🤝 Piani & Rimborsi' },
      { id: 'sync', label: '☁️ Drive & Sync' }
    ]
  }
];
