import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hotFeedFilters } from '../src/hotFeedFilters.js';
import { checkHotPost } from '../src/hotFeedEligibility.js';
import { prepareFeed } from '../src/hotFeed.js';
import { collectEligible, hotFeedSearches } from '../src/hotFeedSearch.js';

const check = (text, position = 'Data Analyst') => checkHotPost({ position, text }, []);

test('annualize monthly salaries and exclude stated offers below ₹6 LPA', () => {
  for (const [pay, expected] of [
    ['₹6 LPA', 6], ['6–10 LPA', 6], ['₹ 6.5 to ₹ 8 Lakhs per annum', 6.5],
    ['Rs. 7 LPA - 12 LPA', 7], ['6+ L.P.A.', 6], ['INR 600000/year', 6],
    ['₹6,00,000 per annum', 6], ['₹50,000/month', 6], ['₹60K–80K per month', 7.2],
    ['₹5,00,000 per month', 60], ['₹7,00,000 p.a.', 7],
    ['₹8 LPA\nSalary: ₹7 LPA', 7], ['𝗖𝗧𝗖: 𝟲 𝗟𝗣𝗔', 6],
  ]) assert.equal(check('Hiring\n'+pay).salaryMinLpa, expected, pay);
  for (const pay of [
    '5.99–8 LPA', '₹4 LPA – ₹6 LPA','₹25,000 – ₹75,000 per month',
    '₹8 LPA\n₹5 LPA', 'between 5 and 9 LPA', '₹4L-₹8 LPA',
    '₹5,00,000 – ₹8,00,000 per year', '₹49,999/month', 'Up to ₹5 LPA', '₹4 LPA max',
  ]) assert.equal(check(pay).rejectReason,'salary-below-6',pay);
});

test('unknown salaries are allowed without bypassing other Hot Feed checks', () => {
  for (const pay of [
    '', 'competitive', 'salary negotiable', 'Role A: 6 LPA\nRole B: up to 8 LPA',
    'CTC up to ₹12 LPA', 'Upto 7 LPA', 'Max: 8 LPA', '₹8 LPA maximum',
    'Current CTC 9 LPA','estimated salary: ₹8 LPA', '₹7 lakh users', '₹9 LPA (max)', 'Up to\n₹12 LPA',
    '5,5 LPA', 'USD 80000/year', 'Stipend: ₹65000/month', '+91 9900000000',
  ]) {
    const post=hotFeedFilters({position:'Data Analyst',text:'Location: Pune\n'+pay});
    assert.equal(post.salaryMinLpa,null,pay);
    assert.equal(post.leftOutBy,null,pay);
  }
  assert.equal(check('Hiring interns').rejectReason,'internship');
  assert.equal(check('Hiring Data Scientist\n5 years').rejectReason,'data-science-experience');
  assert.equal(hotFeedFilters({position:'Data Scientist',text:'Pune\n1–3 years'}).leftOutBy,null);
  assert.equal(hotFeedFilters({position:'Data Analyst',text:'New York'}).leftOutBy,'india-unconfirmed');
});

test('internship exclusions apply across all roles including mixed posts and hashtags', () => {
  for (const value of ['intern', 'Interns', '𝐈𝐧𝐭𝐞𝐫𝐧𝐬𝐡𝐢𝐩', '#SummerInternships', '#DataScienceIntern',
    '#Hiring_Interns', '#InternshipAlert', 'full-time and intern roles']) {
    assert.equal(check(value+'\nSalary: 8 LPA', 'SRE').rejectReason, 'internship', value);
  }
  assert.equal(check('₹6 LPA', 'Data Analyst Intern').rejectReason, 'internship');
  assert.equal(check('International internal team\n6 LPA').rejectReason, null);
});

test('Data Science requires the entire stated experience range to fit 1–3.5 years', () => {
  const science = exp => check('Salary: ₹6 LPA\n'+exp,'Data Scientist');
  for (const exp of ['1 year', '1 to 3.5 years', '2.5–3.5 yrs', '3.5 YOE', '1 year - 3 years']) {
    assert.equal(science(exp).rejectReason, null, exp);
  }
  for (const exp of ['', '0-2 yrs', '3.6 years', '2–4 years','5 years','2+ years','1–3+ years',
    'Minimum 2 years', 'Fresher or 2 years', '1 year contract', '2 yrs SQL\nExperience: 6 years']) {
    assert.equal(science(exp).rejectReason, 'data-science-experience', exp);
  }
  for (const title of ['Data Analyst · Data Scientist', 'Machine Learning Engineer', 'AI/ML Engineer', 'Data Science']) {
    assert.equal(check('7 LPA\n4 yrs',title).rejectReason, 'data-science-experience',title);
  }
  assert.equal(check('Hiring Data Scientist\n6 LPA','').rejectReason, 'data-science-experience');
  assert.equal(check('AI & GenAI Roles\n40 LPA\n6–12 years','SRE').rejectReason, 'data-science-experience');
  assert.equal(check('6 LPA\n5 yrs','Production Support Engineer').rejectReason, null);
  const row = hotFeedFilters({position:'Data Scientist', text:'CTC: 6 LPA\n1.5–3.5 yrs, Pune'});
  assert.deepEqual([row.experienceMin,row.experienceMax,row.experienceBand],[1.5,3.5,'1']);
});

test('imports keep both views after time and activity deduplication', () => {
  const end = 1700000000000;
  const item = (text, ms) => ({text, postedAt:new Date(end-ms), postUrn:'urn:li:activity:'+String(BigInt(end-ms)<<22n)});
  const valid = item('Hiring Data Analyst\nLocation: Pune\n6 LPA',0);
  const posts = prepareFeed([valid,valid,item('Internship\n12 LPA',1),
    item('Hiring Data Scientist\n5 years\n10 LPA',2),item('Hiring SRE\nLocation: Pune',3),
    item('Hiring Data Analyst\n4–10 LPA',4),item('Hiring Data Analyst\n7 LPA',86400001)],end);
  assert.equal(posts.length,5);
  const views = posts.map(hotFeedFilters);
  assert.deepEqual(views.map(p=>p.leftOutBy),[null,'internship','data-science-experience',null,'salary-below-6']);
  assert.equal(views[4].salaryMinLpa,4);
  assert.equal(hotFeedFilters({position:'Data Scientist', text:'Pune\nExperience: 1-3.5 years\n6 LPA'}).leftOutBy,null);
});

test('search keeps all salary and experience levels and internships for Non-filtered', () => {
  const queries = hotFeedSearches();
  assert.ok(queries.length);
  for (const {q} of queries) {
    assert.doesNotMatch(q, /LPA|salary|NOT \(intern/i);
  }
  const end = 1700000000000;
  const row = {postedAt:new Date(end), postUrn:'urn:li:activity:'+String(BigInt(end)<<22n), text:'Hiring Data Analyst\n8 LPA'};
  const posts = [row, {...row,text:'Intern\n8 LPA'}, {...row,text:'Hiring SRE'}, {...row,text:'Data Scientist\n5 years\n4 LPA'}];
  const {accepted,rejected} = collectEligible([...posts,{}],end);
  assert.deepEqual(accepted,posts);
  assert.deepEqual(rejected,{'invalid-post':1});
});
