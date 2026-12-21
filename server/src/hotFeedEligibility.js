// A failed check sends the post to Non-filtered. Keep pay and experience
// available for display and export in every view.
function normalize(value = '') {
  return value.normalize('NFKC').replace(/[\u200b-\u200f\ufeff*]/g, '')
    .replace(/[‐‑‒–—−]/g, '-').replace(/[^\S\n]+/g, ' ');
}

const internship = /interns?\b|intern[\s-]*ships?|\bintern(?:ing|jobs?|roles?|openings?|hiring|opportunit\w+|programs?|positions?)\b/i;
const scienceRole = /\b(?:data\s*scientists?|(?:machine learning|deep learning|applied|computer vision|nlp|ml\s*ops|ml|(?:gen(?:erative)?\s*)?ai(?:\s*[/&-]\s*ml)?|llm|data\s*science)\s*(?:engineers?|engineering|scientists?|developers?|consultants?|roles?|positions?|openings?))\b/i;

// Parse both ends together, so "4–8 LPA" cannot match as just "8 LPA".
const unit = /l\.? *p\.? *a\.?|la(?:kh|c)s?|[lk]\b/i;
const amount = String.raw`(?:₹|INR|Rs\.?)? *\d+(?:,\d+)*(?:\.\d+)? *\+? *(?:${unit.source})?`;
const pay = new RegExp(String.raw`(?<![\w.,$])(${amount})(?:(?:-|to\b|and\b) *(${amount}))? *(?:\/- *)?((?:per |\/ *)(?:annum|year|month)|annually|yearly|monthly|p\.? *[am]\.?)?(?!\w)`, 'gi');

function salaryInfo(text) {
  let floor = Infinity;
  let ceiling = Infinity;
  let unconfirmed = false;
  for (const match of text.matchAll(pay)) {
    const [whole, first, second, period] = match;
    const monthly = /month|^p\.? *m\.?$/i.test(period || '');
    const shared = second?.match(unit)?.[0] || first.match(unit)?.[0];
    if (!shared && !period) continue;
    if (!/^l/i.test(shared || '') && (!period || !/₹|INR|Rs\.?/i.test(whole))) continue;
    const prefix = text.slice(Math.max(0, match.index - 55), match.index).trimEnd().split(/[\n|;]/).at(-1);
    // A bare number of lakhs could describe a user count or a bonus.
    if (!period && !/l\.? *p\.? *a/i.test(whole) && !/\b(salary|ctc|pay|package|compensation|budget)\b/i.test(prefix)) continue;
    if (/\b(?:current|expected|estimated|previous|last drawn|est|stipend|bonus|incentives?)\b[^0-9]*$/i.test(prefix)) continue;
    const suffix = text.slice(match.index + whole.length);
    if (/^ *\(? *(?:expected|estimated|bonus|incentives?)\b/i.test(suffix)) {
      unconfirmed = true;
      continue;
    }
    const upperOnly = /\b(?:up[ -]*to|max(?:imum)?|below|under|less than|at most|within|not exceeding)\b[^0-9]*$|[<≤] *$/i.test(prefix)
      || /^ *\(? *(?:or less|or below|max(?:imum)?\b|cap\b)/i.test(suffix);
    for (const value of [first, second].filter(Boolean)) {
      const number = value.match(/\d+(?:,\d+)*(?:\.\d+)?/)[0];
      if (number.includes(',') && !/^\d{1,3}(?:,\d{2,3})*,\d{3}(?:\.\d+)?$/.test(number)) {
        unconfirmed = true;
        continue;
      }
      const n = Number(number.replaceAll(',', ''));
      const scale = value.match(unit)?.[0] || shared || '';
      const rupees = /^l/i.test(scale) ? 100000 : /^k/i.test(scale) ? 1000 : 1;
      const lpa = n * rupees * (monthly ? 12 : 1) / 100000;
      if (upperOnly) ceiling = Math.min(ceiling, lpa);
      else floor = Math.min(floor, lpa);
    }
  }
  // An upper limit is not a guaranteed minimum, but a cap below ₹6 LPA
  // rules out the offer even when the minimum is unknown.
  // Multiple roles can share a post. A known floor for one of them cannot
  // establish the minimum for another that only gives an upper limit.
  const confirmed = Number.isFinite(floor) && !Number.isFinite(ceiling) && !unconfirmed;
  return { salaryMinLpa: confirmed ? floor : null, belowMinimum: floor < 6 || ceiling < 6 };
}

function scienceExperience(text) {
  if (/\bfreshers?\b|\bno experience\b/i.test(text)) return null;
  const years = /(?<![\d.])(\d+(?:\.\d+)?) *(\+)? *(?:(?:years?|yrs?|yoe)? *(?:-|to\b|and\b) *(\d+(?:\.\d+)?) *(\+)? *)?(?:years?|yrs?|yoe)\b/gi;
  let min = Infinity, max = 0;
  for (const m of text.matchAll(years)) {
    const low = Number(m[1]), high = Number(m[3] ?? m[1]);
    const before = text.slice(Math.max(0, m.index - 35), m.index);
    const after = text.slice(m.index + m[0].length);
    if (m[2] || m[4] || low < 1 || low > high || high > 3.5 ||
        /\b(?:at least|up *to|min(?:imum)?|max(?:imum)?|more than|less than)\b[^\d\n]*$/i.test(before) ||
        /^ *(?:\+|or more|and above|(?:of )?(?:contract|bond|degree|warranty|service agreement|employment bond)|ago|(?:and )?\d+ months?)/i.test(after)) return null;
    min = Math.min(min, low);
    max = Math.max(max, high);
  }
  return max ? { min, max } : null;
}

export function checkHotPost(post, courses) {
  const text = normalize(post.text);
  const position = normalize(post.position);
  const content = position + '\n' + text;
  const body = text.replace(/https?:\/\/\S+/gi, ' ');
  const { salaryMinLpa, belowMinimum } = salaryInfo(body);
  const science = courses.includes('data-science') || scienceRole.test(content) ||
    /\bdata\s*science\b/i.test(position) || (!courses.length && /\bdata\s*science\b/i.test(text));
  // A manually edited position may reveal a conflict but cannot supply
  // missing experience on behalf of the original author.
  const experience = science ? scienceExperience(body) : null;
  let rejectReason = null;
  if (internship.test(content.replaceAll('_', ' '))) rejectReason = 'internship';
  else if (belowMinimum) rejectReason = 'salary-below-6';
  else if (science && (!experience || !scienceExperience(position+'\n'+body))) rejectReason = 'data-science-experience';
  return { rejectReason, salaryMinLpa, experience };
}
