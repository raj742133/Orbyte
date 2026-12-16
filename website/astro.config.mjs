import { defineConfig } from 'astro/config';
import react from '@astrojs/react';

// Static site, deployed to Vercel from this folder. React islands carry the React Bits components.
export default defineConfig({
  site: process.env.SITE_URL || 'https://orbyte-pi.vercel.app',
  output: 'static',
  trailingSlash: 'always',
  build: { assets: '_a' },
  integrations: [react()],
});
