import mongoose from 'mongoose';
import { contactsInText, phoneKey } from './normalize.js';

const person = { name: String, email: String };
const assignment = new mongoose.Schema({
  field: String, key: String, student: String, assignedAt: Date, assignedBy: person,
  endedAt: Date, endedBy: person,
  history: [{ status: String, note: String, at: Date, by: person }],
});
const schema = new mongoose.Schema({
  activity: { type: String, required: true, unique: true },
  postedAt: { type: Date, required: true, index: true },
  author: String, profile: String, headline: String, text: String,
  position: String, review: Boolean, fromExtraSearch: Boolean, emails: [String], phones: [String],
  assignments: [assignment], notes: [{ text: String, at: Date, by: person }],
  closed: { type: Boolean, default: false },
  changedBy: person,
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ updatedAt: -1 });
schema.index({ 'assignments.assignedAt': -1 });
export const HotPost = mongoose.model('HotPost', schema);

// Each LinkedIn activity has one stable ID, even if multiple searches returned it.
export function fromLinkedIn(item) {
  const id = /^urn:li:activity:(\d{18,20})$/.exec(item.postUrn)?.[1];
  const postedAt = new Date(item.postedAt);
  if (!id || !Number.isFinite(+postedAt) || Math.abs(Number(BigInt(id) >> 22n) - +postedAt) > 1000)
    throw new Error('Missing or inconsistent LinkedIn activity and publication time');
  const text = item.text?.trim();
  if (!text) throw new Error('Missing LinkedIn post text');
  const profile = /^https:\/\/(?:[\w-]+\.)?linkedin\.com\/(?:in|company|showcase)\/[^\s]+$/i.test(item.authorLinkedinUrl) ? item.authorLinkedinUrl : '';
  const plain = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
  const { emails } = contactsInText([plain]);
  // Keep local phone numbers as written. LinkedIn posts can be from any country.
  const phones = [];
  const clean = plain.replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+/gi, ' ');
  for (const line of clean.split(/\r?\n/)) {
    const labelled = /contact|call|mobile|whats\s*app|phone|tel\b|directly|📱|📞|📲/i.test(line);
    for (const match of line.matchAll(/(?<![\w#])(?:\+?1[ .-]*\(?\d{3}\)?[ .-]*\(?\d{3}\)?[ .-]*\d{4}|\+?[0-9](?:[ ().-]{0,3}\d){7,14})(?!\d)/g)) {
      const number = match[0];
      const digits = number.replace(/\D/g, '');
      if (/^(\d)\1+$/.test(digits) || /^\d{4}-\d\d-\d\d/.test(number)) continue;
      if (/\b(?:job|req|ref|id|code)\b\D{0,10}$/i.test(line.slice(0,match.index))) continue;
      if (!labelled && !number.startsWith('+') && !/^\d{10}$/.test(number)) continue;
      if (!phones.some(p => phoneKey(p) === phoneKey(number))) phones.push(number);
    }
  }
  const roles = new Set();
  for (const m of plain.matchAll(/\b(?:production|application)\s+support\s+engineers?\b/gi))
    roles.add(/^prod/i.test(m[0]) ? 'Production Support Engineer' : 'Application Support Engineer');
  for (const m of plain.matchAll(/\b(L[12](?:\s*[/&,+-]\s*L?[123])?)\s+(?:(?:it|desktop|network|technical|application|systems?|production)\s+)?(?:support\s+)?engineers?\b/gi))
    roles.add(m[0].replace(/s$/i, '').replace(/\s+/g, ' '));
  // Use an explicit title line for other roles. Never substitute the search keyword for a job title.
  const title = plain.match(/(?:^|\n)[^\w\n]*(?:job title|position|role|job role|designation)\s*[:–-]\s*([^\n|]{3,110})/i)?.[1]?.trim();
  const lead = plain.slice(0, 400).replace(/[#*]/g, '').split(/\n|[|📍🚀💼🔥🔐📢🚨⚡]/u)
    .map(s => s.replace(/^.*?\bhiring\b[\s:–-]*(?:(?:an?|for|new)\s+)*/i, '')
      .replace(/[\s,–-]+(?:with\s+)?(?:experience\s*[:–-]|\d{1,2}\s*(?:\+|[-–]\s*\d+)?\s*(?:yrs?|years?)\b).*$/i, '').trim())
    .find(s => s.length <= 100 && /\b(?:engineers?|developers?|architect|analysts?|scientists?|data (?:science|analytics)|mis executive|sre|support|tester|responder)\b/i.test(s) && !/\b(?:you|we|our|experience|looking|i am|years|have)\b/i.test(s));
  const hiring = /\b(?:hir(?:ing|e)|apply|openings?|vacanc(?:y|ies)|recruiting|join our team|looking for an?|we are looking|walk.in)\b/i.test(plain);
  const seeking = /open\s*to\s*work|looking for (?:a |new )?(?:job|opportunit|new role)|seeking (?:a |new )?(?:job|opportunit)|available for interviews/i.test(plain.slice(0,450));
  return {
    activity: id, postedAt, text, author: item.authorName || 'Unknown author', profile,
    headline: item.authorHeadline ?? '', emails, phones, fromExtraSearch: item.fromExtraSearch === true,
    position: seeking ? '' : title || lead || [...roles].join(' · '),
    review: seeking || !hiring || !(roles.size || title || lead) || !/\/in\//.test(profile),
  };
}

export function prepareFeed(items, end = null) {
  const unique = new Map();
  for (const item of items) {
    const post = fromLinkedIn(item);
    if (end !== null && (+post.postedAt > end || +post.postedAt < end - 86400000)) continue;
    unique.set(post.activity, post);
  }
  return [...unique.values()];
}

export async function importFeed(items, end = null) {
  const posts = prepareFeed(items, end);
  if (!posts.length) return { unique: 0, inserted: 0 };
  await HotPost.init();
  // Replays never change an edited title, contact or assignment.
  const result = await HotPost.bulkWrite(posts.map(post => ({ updateOne: {
    filter: { activity: post.activity },
    update: { $setOnInsert: { ...post, createdAt: new Date(), updatedAt: new Date(), __v: 0 } },
    upsert: true, timestamps: false,
  } })));
  return { unique: posts.length, inserted: result.upsertedCount };
}
