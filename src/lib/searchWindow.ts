/** Minutes in a duration as the SIEMs write it: 5m, 1h0m, PT1H, P1D, now-6m, -5m@m, @every 1h0m. */
export function durationMinutes(value: unknown): number | null {
  const text = String(value ?? '').trim();
  const iso = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(text);
  if (iso && iso.slice(1).some(Boolean)) {
    const [days, hours, minutes, seconds] = iso.slice(1).map((part) => Number(part ?? 0));
    return days * 1440 + hours * 60 + minutes + seconds / 60;
  }
  // Rounding ("@m", "/m") only moves the start by less than one unit.
  const plain = text.replace(/^@every\s+/i, '').replace(/^(now)?-/i, '').replace(/[@/]\w+$/, '');
  if (!/^(\d+\s*[smhdw]\s*)+$/i.test(plain)) return null;
  const unit: Record<string, number> = { s: 1 / 60, m: 1, h: 60, d: 1440, w: 10080 };
  return [...plain.matchAll(/(\d+)\s*([smhdw])/gi)].reduce((sum, [, n, u]) => sum + Number(n) * unit[u.toLowerCase()], 0);
}

/** Minutes between runs. Cron is only read where every gap is the same length. */
export function scheduleMinutes(value: unknown): number | null {
  const text = String(value ?? '').trim();
  const cron = text.split(/\s+/);
  if (cron.length === 5) {
    const [minute, hour, ...rest] = cron;
    if (rest.some((part) => part !== '*')) return null;
    const step = (part: string) => (part === '*' ? 1 : Number(/^(?:\*|0)\/(\d+)$/.exec(part)?.[1] ?? NaN));
    if (hour === '*' && Number.isFinite(step(minute)) && 60 % step(minute) === 0) return step(minute);
    if (/^\d+$/.test(minute) && hour === '*') return 60;
    if (/^\d+$/.test(minute) && /^\*\/\d+$/.test(hour) && 24 % step(hour) === 0) return step(hour) * 60;
    if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) return 1440;
    return null;
  }
  return durationMinutes(text);
}

function words(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes === 1440 ? '' : 's'}`;
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  const rounded = Math.round(minutes * 10) / 10;
  return `${rounded} minute${rounded === 1 ? '' : 's'}`;
}

/** What to tell the user when each run searches less time than passes between runs, or null. */
export function searchGapWarning(schedule: unknown, lookback: unknown): string | null {
  const every = scheduleMinutes(schedule);
  const window = durationMinutes(lookback);
  if (every === null || window === null || window >= every) return null;
  return `This rule runs every ${words(every)} but searches only the last ${words(window)}, so ` +
    `${words(every - window)} between runs are never searched. Use a search window of at least ${words(every)}.`;
}
