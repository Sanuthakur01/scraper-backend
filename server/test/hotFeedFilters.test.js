import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hotFeedFilters } from '../src/hotFeedFilters.js';
import { fromLinkedIn } from '../src/hotFeed.js';

const classify = (position, text, other = {}) => hotFeedFilters({ position, text:text+'\nSalary: 6 LPA', ...other });

test('Hot Feed uses the opening experience rules and known city names', () => {
  const role = 'Application Support Engineer';
  const post = classify(role, 'Location: Bangalore / Pune\nExperience: 4–7 years');
  assert.deepEqual(post.courses, ['production-support']);
  assert.deepEqual(post.cities, ['Bengaluru', 'Pune']);
  assert.equal(post.experienceBand, '4');
  assert.equal(post.experienceMax, 7);
  assert.equal(post.leftOutBy, null);
  for (const [text, reason] of [
    ['Pune · 0-2 yrs', 'experience'], ['Chennai · Fresher', 'experience'],
    ['Hyderabad · 5+ years', 'senior'], ['Mumbai', null],
    ['Location: India\nExperience: 2 years', null], ['Location: New York\n2-4 years', 'india-unconfirmed'],
    ['Location: Remote USA\n2-4 years\nRecruiter in Pune', 'india-unconfirmed'],
    ['2+ years', 'india-unconfirmed'],
  ]) assert.equal(classify(role,text).leftOutBy, reason, text);
});

test('missing experience is allowed outside Data Science without bypassing the other rules', () => {
  for (const title of ['Data Analyst','L1/L2 Engineer']) {
    assert.equal(classify(title,'Location: Pune').leftOutBy,null);
    assert.equal(classify(title,'Location: Pune',{fromExtraSearch:true}).leftOutBy,'extra-search');
    assert.equal(classify(title,'Infosys is hiring in Pune').leftOutBy,'big-company');
    assert.equal(classify(title,'New York').leftOutBy,'india-unconfirmed');
  }
});

test('use explicit names or the LinkedIn author according to profile type', () => {
  const person = {author:'Priya',profile:'https://linkedin.com/in/priya'};
  const page = {author:'Sample Labs',profile:'https://linkedin.com/company/sample'};
  const post = classify('Data Analyst','Example Labs is hiring in Delhi',person);
  assert.equal(post.company,'Example Labs');
  assert.equal(post.hrName,'Priya');
  assert.equal(classify('Data Analyst','Hiring for a Data Analyst\nClient-facing work',person).company,'');
  assert.equal(classify('Data Analyst','We are hiring',page).company,'Sample Labs');
  assert.equal(classify('Data Analyst','We are hiring',page).hrName,'');
  assert.equal(classify('Data Analyst','HR name: Ravi | Location: Pune',page).hrName,'Ravi');
  assert.equal(classify('Data Analyst','Hiring',{author:'Unknown author'}).hrName,'');
});

test('only the hiring company triggers company exclusions, including known aliases', () => {
  const text = 'Data Analyst, Pune, 2-4 years\nSkills: Oracle SQL, IBM DB2';
  assert.equal(classify('Data Analyst', text).leftOutBy, null);
  for (const line of ['Company: Tata Consultancy Services', 'Infosys is hiring for Data Analyst', 'Hiring at Wipro']) {
    assert.equal(classify('Data Analyst', line+'\n'+text).leftOutBy, 'big-company');
  }
  assert.equal(classify('Data Analyst', text, {profile:'https://linkedin.com/company/ibm',author:'IBM India'}).leftOutBy,'big-company');
  assert.equal(classify('Business Analyst', text, {fromExtraSearch:true}).leftOutBy,'extra-search');
});

test('several roles share one post, while unrelated and unclear titles remain unclassified', () => {
  const text = 'Delhi, 1-3 years';
  const post = classify('Data Analyst · Power BI Developer · Data Scientist / SRE', text);
  assert.deepEqual(post.courses, ['data-analyst','data-science','production-support']);
  assert.equal(post.isSre,true);
  assert.equal(classify('L1/L2 Engineer',text).leftOutBy,null);
  assert.equal(classify('Desktop Support Engineer',text).leftOutBy,'no-course');
  assert.equal(classify('Data Science Trainer',text).leftOutBy,'no-course');
  assert.equal(classify('',text).leftOutBy,'no-course');
  const activity = fromLinkedIn({
    postUrn:'urn:li:activity:'+String(1700000000000n<<22n),postedAt:new Date(1700000000000),
    text:'Hiring a Data Scientist with 2-4 years experience in Hyderabad',
  });
  assert.deepEqual(hotFeedFilters(activity).courses,['data-science']);
});
