import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { supabaseAdmin as supabase } from '../src/lib/supabase';
import { isReplicatedHtml, transformScrapedJobToOriginal } from '../src/lib/ingestion/html-transformer';

async function main() {
  const { data: jobs, error } = await supabase
    .from('jobs')
    .select('id, title, organization, vacancies, qualification, age_limit, district, last_date, job_type, apply_url, official_pdf_url, unique_description, unique_description_assamese')
    .eq('status', 'PUBLISHED');

  if (error) {
    console.error('Failed to fetch jobs:', error);
    process.exit(1);
  }

  let updated = 0;
  let skipped = 0;

  for (const job of jobs || []) {
    const needsDesc = isReplicatedHtml(job.unique_description);
    const needsAssamese = !job.unique_description_assamese || job.unique_description_assamese.trim().length < 50 || isReplicatedHtml(job.unique_description_assamese);

    if (!needsDesc && !needsAssamese) {
      skipped++;
      continue;
    }

    const transformed = transformScrapedJobToOriginal({
      title: job.title,
      organization: job.organization,
      vacancies: job.vacancies,
      qualification: job.qualification,
      age_limit: job.age_limit,
      district: job.district,
      last_date: job.last_date,
      job_type: job.job_type,
      apply_url: job.apply_url,
      official_pdf_url: job.official_pdf_url,
      rawHtml: job.unique_description,
    });

    const patch: Record<string, string> = {};
    if (needsDesc) patch.unique_description = transformed.unique_description;
    if (needsAssamese) patch.unique_description_assamese = transformed.unique_description_assamese;

    const { error: upErr } = await supabase.from('jobs').update(patch).eq('id', job.id);
    if (upErr) {
      console.error(`Failed updating ${job.id} (${job.title}):`, upErr.message);
    } else {
      updated++;
    }
  }

  console.log(`Transformation complete. Updated: ${updated}, Skipped (already clean): ${skipped}, Total: ${jobs?.length || 0}`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
