## Hi there 👋

<!--
**Orgindex/Orgindex** is a ✨ _special_ ✨ repository because its `README.md` (this file) appears on your GitHub profile.

Here are some ideas to get you started:

- 🔭 I’m currently working on ...
- 🌱 I’m currently learning ...
- 👯 I’m looking to collaborate on ...
- 🤔 I’m looking for help with ...
- 💬 Ask me about ...
- 📫 How to reach me: ...
- 😄 Pronouns: ...
- ⚡ Fun fact: ...
-->

## Liknande företag

`node scripts/build-related-companies.js` builds the existing static site into
`public/` for Vercel. When `DATABASE_URL` is available, the build prepares a
snapshot of exact SCB industry code and post town groups in a bounded read-only
transaction. It prioritizes named companies with existing canonical pages,
then uses organisation number for stable ordering. Generic industries and
companies flagged non-operating by SCB are excluded from suggestions. The
existing verified secondary industry for Svensk Kylservice is preserved.

Company profiles read at most one small static CDN file, never a new Neon
query. Published SEO pages receive plain HTML links in the build output.
Profiles without peers retain the targeted search link. Without database
access the build serves the previous pilot and search links. The snapshot
refreshes with normal deployments and no import schedules or tables change.

Run `node --test test/related-companies.test.js` for focused checks.
