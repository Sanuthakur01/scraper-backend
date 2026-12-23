import { classifyTitle } from './classify.js';
import { checkHotPost } from './hotFeedEligibility.js';
import { addedJobReason, isExcludedCompany } from './config/filters.js';
import { isSreTitle } from './config/roleBoxes.js';
import { experienceBand, isIndiaLocation, knownCities, parseExperience } from './normalize.js';

const feedCourses = new Set(['production-support', 'data-analyst', 'data-science']);

// The feed can advertise several positions in a single activity. Preserve the
// individual course matches without creating duplicate posts or assignments.
function classifyPositions(position, naukri) {
  const courses = new Set();
  let isSre = false;
  for (const part of position.split(/\s*[·|;\n,]\s*|\s*(?:\/|&|\band\b)\s*(?=(?:senior |junior )?(?:data |production |application |site reliability|sre\b))/i)) {
    const title = part.replace(/\b(engineer|analyst|scientist|developer)s\b/gi, '$1')
      .replace(/\b(L[12](?:\s*[/&-]\s*L?[123])?)\s+((?:network|systems?|it|technical)\s+)?engineer\b/gi, '$1 $2support engineer');
    const course = classifyTitle(title);
    if (feedCourses.has(course) || (naukri && course==='data-engineering')) courses.add(course);
    if (course === 'production-support' && isSreTitle(title)) isSre = true;
  }
  return { courses: [...courses], isSre };
}

function nameField(value) {
  const name = value?.split(/[\n|;•!]|\p{Extended_Pictographic}|:\s+|\s+[–—-]\s+|\s+(?:location|position|role|phone|email|experience|job title|contact)\s*[:–-]/iu)[0].trim();
  if (!name || name.length > 90 || !/\p{L}/u.test(name) || /@|https?:|^(?:unknown(?: author)?|confidential|undisclosed|not (?:stated|disclosed|available)|n\/a|our client)$/i.test(name)) return '';
  return name;
}

function postNames(post, text) {
  const named = text.match(/\b(?:company(?: name)?|employer|client)(?:\s*:|\s+[-–])\s*([^\n|,]+)/i);
  const hiring = text.match(/^[^\w\n]*([\w .&'-]{2,65}?)\s+(?:(is|are)\s+)?(?:now\s+)?hiring\b/im);
  const at = text.match(/\b(hiring (?:at|for)|join us at|opportunity at)\s*[:–-]?\s+([^\n|,]+)/i);
  const page = /\/(?:company|showcase)\//.test(post.profile);
  const author = nameField(post.author);
  const hr = text.match(/\b(?:hr(?: name)?|recruiter(?: name)?|contact person|hiring manager)\s*[:–-]\s*([^\n|,]+)/i);
  if (post.source==='Naukri') return {company:author, hrName:nameField(hr?.[1])};
  // "Hiring for a Data Analyst" is a role. Only take a company from an
  // explicit field, a company page, or an unambiguous posting phrase.
  const statement = hiring?.[2]?.toLowerCase() === 'is' || isExcludedCompany(hiring?.[1]) ? nameField(hiring?.[1]) : '';
  const employerAt = at && (at[1].toLowerCase() !== 'hiring for' || isExcludedCompany(at[2])) ? nameField(at[2]) : '';
  const candidate = nameField(named?.[1]) || statement || employerAt;
  const company = candidate && !/^(?:an? |our |we |remote work )|\bis (?:a|an|the)\b/i.test(candidate)
    ? candidate : (page ? author : '');
  return { company, hrName: nameField(hr?.[1]) || (page ? '' : author) };
}

export function hotFeedFilters(post) {
  const text = post.text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff*#]/g, '');
  const position = (post.position || '').normalize('NFKC');
  const { courses, isSre } = classifyPositions(position, post.source==='Naukri');
  const { salaryMinLpa, experience, rejectReason } = checkHotPost(post, courses);
  const stated = text.match(/\b(?:experience|exp|yoe)(?:\s+required)?\s*[:–-]\s*(\d{1,2}\s*\+?)\s*(?:years?|yrs?)\b/i);
  const { min, max } = experience ?? parseExperience(position, stated && 'Minimum ' + stated[1] + ' years', text);
  // Unlike the India-only job searches, LinkedIn post searches are worldwide.
  // Prefer the job location over incidental mentions in the recruiter signature.
  const locations = [...text.matchAll(/(?:📍|\b(?:job |work )?locations?\s*[:–-])\s*([^\n|;]+)/gi)];
  const location = locations.length ? locations.map(m => m[1]).join(' ') : text;
  const cities = knownCities(location);
  const inIndia = isIndiaLocation(location, { indiaOnlySearch: false });
  const { company, hrName } = postNames(post, text);
  const reason = rejectReason ?? addedJobReason({ company, experienceMin: min })
    ?? (post.fromExtraSearch ? 'extra-search' : null);
  // Keep manual decisions consistent across the live feed, index rebuilds and assignment reports.
  const leftOutBy = post.reviewDecision === 'filtered' ? null
    : post.reviewDecision === 'nonfiltered' ? 'manual-review'
    : reason ?? (!courses.length ? 'no-course' : !inIndia ? 'india-unconfirmed' : null);
  return { company, hrName, courses, isSre, cities, salaryMinLpa, experienceMin: min, experienceMax: max,
    experienceBand: experienceBand(min == null ? null : Math.floor(min)), leftOutBy };
}
