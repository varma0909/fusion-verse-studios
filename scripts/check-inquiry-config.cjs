// Netlify must supply both public settings when Next.js compiles the browser bundle.
if (process.env.NETLIFY === 'true') {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || url.includes('your-project') || !key?.trim()) {
    console.error('Cannot build the public inquiry form. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY for this Netlify deploy context.');
    process.exitCode = 1;
  }
}
