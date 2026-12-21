import { COURSES } from './config/courses.js';
import { fromLinkedIn } from './hotFeed.js';

// Keep the same role combinations and sorting as the daily LinkedIn searches.
const searches = [
  '"Production Support Engineer"',
  '"Application Support Engineer"',
  '"L1/L2 Engineer" OR "L1/L2 Support Engineer" OR "L1 L2 Engineer" OR "L1 L2 Support Engineer"',
  '"L1 Engineer" OR "L2 Engineer" OR "L1 Support Engineer" OR "L2 Support Engineer"',
  '"L1/L2" AND "Engineer" AND "hiring"',
  '"Production Support Engineers" OR "Application Support Engineers" OR "L1/L2 Engineers"',
  '("data analyst") AND (hiring OR apply OR opening OR vacancy OR recruiting)',
  '("data scientist") AND (hiring OR apply OR opening OR vacancy OR recruiting)',
  '"power bi developer" OR "power bi analyst" OR "power bi consultant" OR "tableau developer"',
  '"data analytics" AND hiring',
  '"analytics consultant" OR "insights analyst" OR "reporting analyst"',
  '"business intelligence analyst" OR "business intelligence developer" OR "product analyst"',
  '"MIS analyst" OR "MIS executive" OR "business analyst"',
  '"machine learning engineer" OR "ML engineer" OR "AI/ML engineer"',
  '"AI engineer" OR "GenAI engineer" OR "LLM engineer"',
  '"NLP engineer" OR "computer vision engineer" OR "MLOps engineer" OR "deep learning engineer"',
  '"applied scientist" OR "machine learning scientist" OR "data science consultant"',
  '"data scientist" AND hiring AND (resume OR CV)',
  '"data analyst" AND hiring AND (resume OR CV)',
  '"AI Engineer" AND hiring AND (resume OR CV)',
  '"Business analyst" AND hiring AND (resume OR CV)',
  '"data science" AND hiring',
  '"site reliability engineer" OR "SRE engineer" OR "SRE" AND "hiring"',
  '"production support" OR "application support"',
];

export function hotFeedSearches() {
  const queries = [...searches];
  const covered = queries.join(' ').toLowerCase();
  for (const course of COURSES) {
    if (!['production-support', 'data-analyst', 'data-science'].includes(course.id)) continue;
    const terms = [...course.searchTerms, ...(course.extraSearchTerms || [])]
      .map(t => '"'+t+'"').filter(term => !covered.includes(term.toLowerCase()));
    while (terms.length) queries.push(terms.splice(0, 4).join(' OR '));
  }
  return queries.map((q, i) => ({
    q,
    sort: i < 8 || i >= 22 ? 'DATE_POSTED' : 'RELEVANCE',
  }));
}

// Both views use the same search. Only validate the post and collection window here.
export function collectEligible(items, end) {
  const accepted = [];
  const rejected = {};
  for (const item of items) {
    let post;
    try {
      post = fromLinkedIn(item);
    } catch {
      rejected['invalid-post'] = (rejected['invalid-post'] || 0) + 1;
      continue;
    }
    if (+post.postedAt > end || +post.postedAt < end - 86400000)
      rejected['outside-window'] = (rejected['outside-window'] || 0) + 1;
    else accepted.push(item);
  }
  return { accepted, rejected };
}
