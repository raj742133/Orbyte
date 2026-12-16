import { defineConfig } from 'astro/config';

// Static site, deployed to Vercel from this folder. SITE is the production URL (canonical links, sitemap-free).
export default defineConfig({
  site: process.env.SITE_URL || 'https://orbyte-pi.vercel.app',
  output: 'static',
  trailingSlash: 'always',
  build: { assets: '_a' },
});
