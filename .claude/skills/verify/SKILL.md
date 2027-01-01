---
name: verify
description: "Check a change to the Frame Utah site the way a homeowner on a phone would meet it, and try to break it. Use before you call any change to a page, form, script, style, redirect or function done, and before you ask Ryan to merge. Not needed for notes alone."
user-invocable: true
---

# Verify a Frame Utah change

The point is to find what's wrong, not to confirm that it's right. A passing check is not proof that
the call button works.

## 1. Say what the change should do
One sentence, from the visitor's side: "On the Midway page, tapping Text opens a message to the
business." If you can't write it, find out before you go on. Then list which pages it reaches.
`global.css`, `global-modal.js` and the shared scripts reach every page.

## 2. Run the fast checks
```bash
bash .claude/skills/verify/static-checks.sh
```
About a minute, nothing to install, nothing sent anywhere. Every line must say `ok`. If one fails on
a clean copy of `main` too, say so; don't quietly fix or skip it.

## 3. Look at it
You need a real browser at phone width (390) and desktop width (1440).

- **You have one** (packages are installed and Chromium is there): run the tests that match the
  change.

  | You changed | Run |
  |---|---|
  | A form, or lead tracking | `npm run test:lead-form` and `npm run test:form-accessibility` |
  | The Call and Text bar, a menu, a shared style or script | `npm run test:mobile-ui` |
  | The owner sign-in or dashboard | `npm run test:owner-gate` and `npm run test:dashboard-session-client` |

  Then open the changed pages yourself at both widths and take a picture of each.
- **You don't** (Claude's cloud threads usually have none): open the draft pull request. The
  Compliance Gate runs the lead form, mobile and dashboard tests on GitHub. It does not run
  `test:form-accessibility` or `test:owner-gate`, so list those under "Not tested". When a served file changed, **Screenshot check** also
  draws five key pages before and after, on desktop and phone. Open its pictures and look; it never
  fails on a bad-looking page. It covers the home page, Salt Lake City, roof repair, contact and one
  blog post, so if your page isn't one of those, say that nobody has looked at it and give the
  preview link with the exact pages and widths to check.

Don't install packages or a browser without Ryan's yes.

## 4. Try to break it
Pick the ones that fit and add at least one of your own.
- Phone width, 200% text size: does anything overlap the Call and Text bar or run off the side?
- Tab through with the keyboard: can you reach, use and close it?
- Form: empty, a nine-digit number, an outside-US number, emoji, a 5,000-letter message, two quick
  taps on Send. Exactly one request should leave, or none, with a message a person understands.
- Slow or failed network: does the form say so, and is the phone number still there?
- With JavaScript off: do the phone link and the words still work?
- The page before and after this one: did a shared file change them too?
- Search: one title, one main heading, the page's own canonical address, still in the sitemap.

**Never** send a real lead, text, call or review request. The browser tests answer the form's request
themselves. Testing by hand, block `**/functions/v1/**` first.

## 5. Report
Put this in the pull request. The repository is public: no customer details, private numbers or
unfixed weaknesses.

```
Meant to do: <one sentence>
Tested: <what you ran or did, on which pages and widths>
Passed: <...>
Broke, now fixed: <... or nothing>
Not tested: <what, and why>
Look at: <preview pages for Ryan, phone and desktop>
```

"Not tested" is never empty by habit. Texts, real calls, database rules and the live site after the
merge can't be tested from a branch. Say so.
