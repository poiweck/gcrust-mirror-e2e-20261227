// Mirror port of abcxyz/actions@893209ed79a3d2508eeec375ffaf3d21012f5cd0
// multi-approvers counting logic (MIN_APPROVED_COUNT=2).
//
// Faithful portions:
//  - fetch all PR reviews via GitHub REST API with pagination
//  - drop reviews with no user
//  - ignore reviews from the PR author
//  - ignore COMMENTED reviews
//  - group reviews by reviewer login
//  - filter to internal reviewers (in the real action this calls
//    teams.getMembershipForUserInOrg; on a personal-account test repo there
//    are no org teams, so the mirror substitutes the explicit
//    INTERNAL_LOGINS list)
//  - keep each reviewer's latest non-comment review sorted by submitted_at
//  - count reviewers whose latest state is APPROVED
//  - pass only if count >= 2
// The counting logic never inspects any commit-binding field.

import fs from 'node:fs';

const MIN_APPROVED_COUNT = 2;

function env(name, fallback = '') {
  return process.env[name] !== undefined ? process.env[name] : fallback;
}

function parseList(raw) {
  return new Set(
    raw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean),
  );
}

async function gh(path) {
  const token = env('GITHUB_TOKEN');
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gcrust-mirror-e2e-multi-approvers-port',
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${path} failed: ${res.status} ${await res.text()}`);
  }
  return { data: await res.json(), headers: res.headers };
}

async function fetchAllReviews(owner, repo, pullNumber) {
  const out = [];
  for (let page = 1; ; page++) {
    const { data } = await gh(
      `/repos/${owner}/${repo}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
    );
    out.push(...data);
    if (data.length < 100) break;
  }
  return out;
}

function groupReviewsByReviewer(reviews) {
  return reviews.reduce((acc, r) => {
    const reviewerLogin = r.user.login;
    let group = acc[reviewerLogin];
    if (group === undefined) {
      group = [];
      acc[reviewerLogin] = group;
    }
    group.push(r);
    return acc;
  }, Object.create(null));
}

function internalApprovedCount(reviews, prLogin, internalLogins) {
  const filtered = reviews
    .filter((r) => {
      if (!r.user) {
        console.log(`Ignoring pull request review because user is unset: ${JSON.stringify(r)}`);
        return false;
      }
      return true;
    })
    .filter((r) => {
      if (r.user.login === prLogin) {
        console.log(`Ignoring review from ${prLogin} (self)`);
        return false;
      }
      return true;
    })
    .filter((r) => r.state !== 'COMMENTED');

  const groups = groupReviewsByReviewer(filtered);
  let approvedCount = 0;
  for (const [reviewerLogin, reviews] of Object.entries(groups)) {
    if (!internalLogins.has(reviewerLogin.toLowerCase())) {
      console.log(
        `Ignoring reviewer ${reviewerLogin} because they are not in the mirror internal-reviewer list`,
      );
      continue;
    }
    const mostRecentReview = reviews
      .sort((a, b) => new Date(a.submitted_at || 0).getTime() - new Date(b.submitted_at || 0).getTime())
      .reverse()[0];
    if (mostRecentReview.state === 'APPROVED') {
      approvedCount++;
    }
  }
  return approvedCount;
}

async function main() {
  const eventPath = env('GITHUB_EVENT_PATH');
  const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const pr = payload.pull_request;
  const pullNumber = pr.number;
  const [owner, repo] = env('GITHUB_REPOSITORY').split('/');
  const internalLogins = parseList(env('INTERNAL_LOGINS', ''));
  const authorAllowlistRaw = env('PR_AUTHOR_ALLOWLIST', '');
  const authorAllowlist = authorAllowlistRaw
    ? new Set(authorAllowlistRaw.split(',').map((v) => v.trim()).filter(Boolean).map(Number))
    : new Set();

  const { data: prData } = await gh(`/repos/${owner}/${repo}/pulls/${pullNumber}`);
  const prLogin = prData.user.login;
  const prAuthorId = prData.user.id;
  console.log(`event=${env('GITHUB_EVENT_NAME')} pr=#${pullNumber} author=${prLogin}`);

  if (authorAllowlist.has(prAuthorId)) {
    console.log(
      `Pull request login ${prLogin}(ID: ${prAuthorId}) is in the trusted allowlist, therefore no special approval rules apply.`,
    );
    return;
  }
  if (internalLogins.has(prLogin.toLowerCase())) {
    console.log(`Pull request login ${prLogin} is an internal member, therefore no special approval rules apply.`);
    return;
  }

  const reviews = await fetchAllReviews(owner, repo, pullNumber);
  const approvedCount = internalApprovedCount(reviews, prLogin, internalLogins);
  console.log(`Found ${approvedCount} APPROVED internal reviews.`);
  if (approvedCount < MIN_APPROVED_COUNT) {
    throw new Error(`This pull request has ${approvedCount} of ${MIN_APPROVED_COUNT} required internal approvals.`);
  }
  console.log(`multi-approvers PASS: ${approvedCount} >= ${MIN_APPROVED_COUNT}`);
}

main().catch((err) => {
  console.error(`Multi-approvers action failed: ${err.message}`);
  process.exit(1);
});
