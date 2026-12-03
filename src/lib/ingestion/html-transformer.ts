import * as cheerio from 'cheerio';

export interface JobTransformInput {
  title: string;
  organization?: string | null;
  vacancies?: string | null;
  qualification?: string | null;
  age_limit?: string | null;
  salary?: string | null;
  district?: string | null;
  last_date?: string | null;
  job_type?: string | null;
  apply_url?: string | null;
  official_pdf_url?: string | null;
  rawHtml?: string | null;
}

export interface TransformedJobContent {
  unique_description: string;
  unique_description_assamese: string;
}

const SOURCE_MARKERS = [
  'PostBody',
  'ac-highlight-table',
  'New-AC',
  'assamcareer',
  'jobassam',
  'font-family: arial',
  'clear: both; margin: 10px',
];

export function isReplicatedHtml(html?: string | null): boolean {
  if (!html || html.trim().length < 80) return true;
  const lower = html.toLowerCase();
  return SOURCE_MARKERS.some((m) => lower.includes(m.toLowerCase()));
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cleanText(str: string): string {
  return str
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(assamcareer\.com|jobassam\.in|assamcareer|jobassam)/gi, 'AssamJobsHub')
    .trim();
}

function isNoiseLine(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.length < 4 ||
    lower.includes('telegram') ||
    lower.includes('whatsapp') ||
    lower.includes('join our') ||
    lower.includes('follow us') ||
    lower.includes('click here') ||
    lower.includes('advertisement') ||
    lower.includes('new-ac') ||
    lower.includes('download app') ||
    lower.includes('assamcareer') ||
    lower.includes('jobassam')
  );
}

function formatReadableDate(dateStr?: string | null): string {
  if (!dateStr) return 'Check Official Notification';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return cleanText(dateStr);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
}

export function transformScrapedJobToOriginal(input: JobTransformInput): TransformedJobContent {
  const title = cleanText(input.title || 'Recruitment Notification');
  const org = cleanText(input.organization || 'Concerned Recruiting Authority');
  const vacancies = cleanText(input.vacancies || 'As per official notification');
  const qualification = cleanText(input.qualification || 'Refer to official advertisement');
  const ageLimit = cleanText(input.age_limit || 'As per Government / Institutional norms');
  const salary = cleanText(input.salary || 'As per prescribed pay scale / norms');
  const district = cleanText(input.district || 'Assam');
  const lastDate = formatReadableDate(input.last_date);
  const jobType = (input.job_type || 'GOVERNMENT').toUpperCase();

  const tableRows: Array<{ label: string; value: string }> = [];
  const extractedBullets: string[] = [];
  const extractedParagraphs: string[] = [];

  if (input.rawHtml) {
    const $ = cheerio.load(input.rawHtml);
    $('script, style, ins, iframe, noscript, .adsbygoogle').remove();

    // Extract key-value pairs from tables
    $('table tr').each((_, tr) => {
      const cells = $(tr).find('th, td');
      if (cells.length >= 2) {
        const k = cleanText($(cells[0]).text()).replace(/[:\-]+$/, '');
        const v = cleanText($(cells[1]).text());
        if (k && v && !isNoiseLine(k) && !isNoiseLine(v) && k.length < 60 && v.length < 280) {
          const exists = tableRows.some((r) => r.label.toLowerCase() === k.toLowerCase());
          if (!exists) {
            tableRows.push({ label: k, value: v });
          }
        }
      }
    });

    // Extract meaningful list items
    $('li').each((_, li) => {
      const txt = cleanText($(li).text());
      if (txt.length >= 20 && txt.length <= 360 && !isNoiseLine(txt)) {
        if (!extractedBullets.includes(txt)) {
          extractedBullets.push(txt);
        }
      }
    });

    // Extract meaningful paragraphs
    $('p').each((_, p) => {
      const txt = cleanText($(p).text());
      if (txt.length >= 45 && txt.length <= 500 && !isNoiseLine(txt)) {
        if (!extractedParagraphs.includes(txt)) {
          extractedParagraphs.push(txt);
        }
      }
    });
  }

  // Build normalized summary table merging DB metadata + extracted rows
  const coreRows: Array<{ label: string; value: string }> = [
    { label: 'Recruiting Organization', value: org },
    { label: 'Post / Notification Title', value: title },
    { label: 'Category', value: jobType.replace('_', ' ') },
    { label: 'Total Vacancies', value: vacancies },
    { label: 'Job Location', value: district },
    { label: 'Educational Qualification', value: qualification },
    { label: 'Age Limit', value: ageLimit },
    { label: 'Pay / Emoluments', value: salary },
    { label: 'Last Date', value: lastDate },
  ];

  // Append up to 6 additional extracted rows (like Application Fee, Helpline, Selection Mode)
  const skipLabels = new Set(coreRows.map((r) => r.label.toLowerCase()));
  for (const row of tableRows) {
    const low = row.label.toLowerCase();
    if (
      !skipLabels.has(low) &&
      !low.includes('organization') &&
      !low.includes('post name') &&
      !low.includes('last date') &&
      !low.includes('apply') &&
      !low.includes('advertisement') &&
      !low.includes('official website') &&
      coreRows.length < 15
    ) {
      coreRows.push(row);
      skipLabels.add(low);
    }
  }

  const isGovtOrRailway = jobType === 'GOVERNMENT' || jobType === 'RAILWAY';
  const isResultOrAdmit = jobType === 'RESULT' || jobType === 'ADMIT_CARD';
  const isAdmissionOrScholarship = jobType === 'ADMISSION' || jobType === 'SCHOLARSHIP';

  const overviewLead = isResultOrAdmit
    ? `<strong>${escapeHtml(org)}</strong> has released the official update regarding <strong>${escapeHtml(title)}</strong>. Candidates who appeared for or applied under this recruitment cycle can now verify their status, download official documents, and review the schedule summarized below.`
    : isAdmissionOrScholarship
      ? `<strong>${escapeHtml(org)}</strong> has invited eligible students and candidates from <strong>${escapeHtml(district)}</strong> and across Assam for <strong>${escapeHtml(title)}</strong>. Applicants are advised to review the eligibility criteria, required documents, and submission deadline of <strong>${escapeHtml(lastDate)}</strong> carefully before applying.`
      : `<strong>${escapeHtml(org)}</strong> has published an official recruitment notification for <strong>${escapeHtml(title)}</strong> (${escapeHtml(vacancies)}). Eligible candidates in <strong>${escapeHtml(district)}</strong> and across Assam who meet the prescribed educational qualifications and age criteria can submit their applications on or before <strong>${escapeHtml(lastDate)}</strong>.`;

  const extraContext =
    extractedParagraphs.length > 0
      ? `<p>${escapeHtml(extractedParagraphs.slice(0, 2).join(' '))}</p>`
      : '';

  const bulletsHtml =
    extractedBullets.length > 0
      ? `<h3>Key Highlights &amp; Post Particulars</h3>
<ul>
${extractedBullets
  .slice(0, 10)
  .map((b) => `  <li>${escapeHtml(b)}</li>`)
  .join('\n')}
</ul>`
      : '';

  const relaxationHtml = isGovtOrRailway
    ? `<p><strong>Age Relaxation:</strong> Upper age relaxation is applicable for reserved categories in accordance with Government of Assam / Central Government norms (typically 3 years for OBC/MOBC, 5 years for SC/ST, and 10 years for PwBD candidates, subject to the official advertisement).</p>`
    : '';

  const selectionMode =
    extractedBullets.find((b) => /interview|written|exam|merit|skill|test/i.test(b)) ||
    'Selection will be conducted based on prescribed shortlisting, written examination, skill test, or personal interview as notified by the recruiting authority.';

  const tableHtml = `<table class="table-auto w-full mb-4 border-collapse border border-slate-300 dark:border-slate-700">
<thead>
  <tr>
    <th class="border border-slate-300 dark:border-slate-700 px-3 py-2 text-left">Particulars</th>
    <th class="border border-slate-300 dark:border-slate-700 px-3 py-2 text-left">Details</th>
  </tr>
</thead>
<tbody>
${coreRows
  .map(
    (r) => `  <tr>
    <td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">${escapeHtml(r.label)}</td>
    <td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(r.value)}</td>
  </tr>`
  )
  .join('\n')}
</tbody>
</table>`;

  const unique_description = `<h3>Overview</h3>
<p>${overviewLead}</p>
${extraContext}

<h3>Notification Summary</h3>
${tableHtml}

${bulletsHtml}

<h3>Eligibility &amp; Selection Criteria</h3>
<ul>
  <li><strong>Educational Qualification:</strong> ${escapeHtml(qualification)}</li>
  <li><strong>Age Limit:</strong> ${escapeHtml(ageLimit)}</li>
  <li><strong>Selection Process:</strong> ${escapeHtml(selectionMode)}</li>
</ul>
${relaxationHtml}

<h3>Documents Required</h3>
<ul>
  <li>Recent passport-size colour photographs and scanned signature.</li>
  <li>HSLC / 10th Admit Card or Birth Certificate for age verification.</li>
  <li>All relevant educational mark sheets and pass certificates.</li>
  <li>Caste / Category / EWS / PwBD certificate (if claiming reservation), and valid Photo ID (Aadhaar/PAN/Voter ID).</li>
</ul>

<h3>Application Checklist</h3>
<p>Before submitting your application for <strong>${escapeHtml(title)}</strong>, verify all dates, fee exemptions, and submission mode (Online / Walk-in / Offline) from the official notification link provided on this page. Keep a printed copy of the submitted form or acknowledgment receipt for document verification.</p>`;

  const unique_description_assamese = `<h3>চমু বিৱৰণ</h3>
<p><strong>${escapeHtml(org)}</strong>-ৰ অধীনত <strong>${escapeHtml(title)}</strong>-ৰ বাবে অফিচিয়েল জাননী প্ৰকাশ কৰা হৈছে। অসমৰ আগ্ৰহী আৰু যোগ্য প্ৰাৰ্থীসকলে নিৰ্ধাৰিত অৰ্হতা পূৰণ কৰি <strong>${escapeHtml(lastDate)}</strong> তাৰিখ বা তাৰ পূৰ্বে আবেদন প্ৰক্ৰিয়া সম্পূৰ্ণ কৰিব পাৰিব।</p>

<h3>নিযুক্তিৰ সাৰাংশ</h3>
<table class="table-auto w-full mb-4 border-collapse border border-slate-300 dark:border-slate-700">
<thead>
  <tr>
    <th class="border border-slate-300 dark:border-slate-700 px-3 py-2 text-left">বিৱৰণ</th>
    <th class="border border-slate-300 dark:border-slate-700 px-3 py-2 text-left">তথ্য</th>
  </tr>
</thead>
<tbody>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">প্ৰতিষ্ঠান</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(org)}</td></tr>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">পদৰ নাম</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(title)}</td></tr>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">মুঠ পদ</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(vacancies)}</td></tr>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">শিক্ষাগত অৰ্হতা</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(qualification)}</td></tr>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">বয়সৰ সীমা</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(ageLimit)}</td></tr>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">চাকৰিৰ স্থান</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(district)}</td></tr>
  <tr><td class="border border-slate-300 dark:border-slate-700 px-3 py-2 font-semibold">অন্তিম তাৰিখ</td><td class="border border-slate-300 dark:border-slate-700 px-3 py-2">${escapeHtml(lastDate)}</td></tr>
</tbody>
</table>

<h3>প্ৰয়োজনীয় নথিপত্ৰ আৰু আবেদন প্ৰক্ৰিয়া</h3>
<ul>
  <li>শেহতীয়া পাছপৰ্ট আকাৰৰ ফটো আৰু স্বাক্ষৰ।</li>
  <li>বয়সৰ প্ৰমাণপত্ৰ (মেট্ৰিকৰ এডমিট কাৰ্ড) আৰু সকলো শিক্ষাগত অৰ্হতাৰ নথিপত্ৰ।</li>
  <li>জাতি/সংৰক্ষণৰ প্ৰমাণপত্ৰ (প্ৰযোজ্য হ'লে) আৰু বৈধ পৰিচয় পত্ৰ।</li>
  <li>আবেদন কৰাৰ পূৰ্বে তলত দিয়া অফিচিয়েল জাননী PDF খন ভালদৰে পঢ়ি নিশ্চিত হ'ব।</li>
</ul>`;

  return { unique_description, unique_description_assamese };
}
