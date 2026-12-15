// Turns the retention wording of a schedule ("Current FY + 4", "Event + 5", "Permanent")
// into a rule the tool can count with. Wording it does not know becomes `unrecognised`:
// the tool then shows the words as written and works out no date from them.

export type Rule =
  | { kind: 'permanent' }
  | { kind: 'none' }
  | { kind: 'fy_count'; years: number }
  | { kind: 'current_fy_plus'; years: number }
  | { kind: 'event_plus'; years: number }
  | { kind: 'unrecognised' };

const MAX_YEARS = 200;

function count(digits: string): number | null {
  const n = Number(digits);
  return Number.isInteger(n) && n >= 0 && n <= MAX_YEARS ? n : null;
}

export function parseRule(text: string): Rule {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (t === '' || t === 'n/a') return { kind: 'none' };
  if (t === 'permanent') return { kind: 'permanent' };

  // An academic year ("AY") is counted exactly like a fiscal year ("FY").
  let m = /^(\d+) ?[fa]y$/.exec(t);
  if (m) {
    const years = count(m[1]!);
    return years === null ? { kind: 'unrecognised' } : { kind: 'fy_count', years };
  }

  if (/^current( [fa]y)?$/.test(t)) return { kind: 'current_fy_plus', years: 0 };

  m = /^current( ?[fa]y)? ?\+ ?(\d+)( ?[fa]y)?$/.exec(t);
  if (m) {
    const years = count(m[2]!);
    return years === null ? { kind: 'unrecognised' } : { kind: 'current_fy_plus', years };
  }

  if (t === 'event') return { kind: 'event_plus', years: 0 };

  m = /^event ?\+ ?(\d+)( ?[fa]y)?$/.exec(t);
  if (m) {
    const years = count(m[1]!);
    return years === null ? { kind: 'unrecognised' } : { kind: 'event_plus', years };
  }

  return { kind: 'unrecognised' };
}
