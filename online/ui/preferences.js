export function preferences(partition) {
  return {
    pref(key, fallback) {
      if (key === 'project') {
        try {
          const current = sessionStorage.getItem('ticket.' + partition + '.project');
          if (current) return current;
        } catch { /* Fall back to the last project used in this browser. */ }
      }
      try { return localStorage.getItem('ticket.' + partition + '.' + key) ?? fallback; }
      catch { return fallback; }
    },
    setPref(key, value) {
      if (!['project', 'language', 'model', 'recentModels'].includes(key) && !/^effort\..{1,200}$/.test(key)) return;
      if (typeof value !== 'string' || value.length > (key === 'recentModels' ? 1024 : 200)) return;
      if (key === 'project') {
        try { sessionStorage.setItem('ticket.' + partition + '.project', value); } catch { /* Optional only. */ }
      }
      try { localStorage.setItem('ticket.' + partition + '.' + key, value); } catch { /* Optional only. */ }
    },
  };
}
