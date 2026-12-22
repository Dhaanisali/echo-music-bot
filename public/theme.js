// Runs before the page is drawn, so the chosen theme does not flash in late. Each person picks their own.
try { const t = localStorage.getItem('theme'); if (['paper', 'matcha', 'midnight'].includes(t)) document.documentElement.dataset.theme = t; } catch { /* not allowed here */ }
