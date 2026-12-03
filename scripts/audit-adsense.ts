import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { supabaseAdmin as supabase } from '../src/lib/supabase';

async function main() {
  const { data: jobs, error } = await supabase
    .from('jobs')
    .select('id, title, unique_description, unique_description_assamese')
    .eq('status', 'PUBLISHED');

  if (error) { console.error(error); return; }
  const total = jobs?.length || 0;
  const rawScraped = (jobs || []).filter(j =>
    !j.unique_description ||
    j.unique_description.includes('PostBody') ||
    j.unique_description.includes('ac-highlight-table') ||
    j.unique_description.includes('New-AC') ||
    j.unique_description.includes('assamcareer') ||
    j.unique_description.includes('jobassam')
  );
  const missingAssamese = (jobs || []).filter(j => !j.unique_description_assamese || j.unique_description_assamese.trim().length < 50);
  console.log({ total, rawScraped: rawScraped.length, missingAssamese: missingAssamese.length });
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
