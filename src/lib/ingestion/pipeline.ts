import { approveQueueItemAction } from '@/app/admin/studio/ingestion/actions';
import { rewriteJobWithGemini } from './gemini-rewriter';
import { transformScrapedJobToOriginal } from './html-transformer';
import { parseFlexibleDate, toSafeISOString } from '@/lib/dateUtils';

import { supabaseAdmin as supabase } from "@/lib/supabase";
import crypto from "crypto";
import { evaluateJobAssamPromotionalContent } from "./jobassam-firewall";

import { NormalizedPayload, QueueItem, IngestionSource } from "./types";
import { SourceAdapter } from "./BaseAdapter";
import { normalizeTitle, normalizeOrg, extractAdvtNo, normalizeDate, calculateSimilarity } from "./duplicate-matcher";

export class IngestionPipeline {
  
  static generateHash(payload: NormalizedPayload): string {
    const hashString = `${payload.sourceUrl}-${payload.title}-${payload.organization || ''}`;
    return crypto.createHash('sha256').update(hashString).digest('hex');
  }

  
    static calculateQualityScore(payload: NormalizedPayload): number {
    let score = 0;
    const type = payload.contentType;
    
    // Universal basics (20 points max)
      if (payload.title && payload.title.length > 5) score += 10;
      if (payload.sourceUrl && this.isValidUrl(payload.sourceUrl)) score += 10;
      
      const tLow = payload.title ? payload.title.toLowerCase().trim() : '';
      if (tLow === 'advertisement' || tLow === 'notice' || tLow === 'corrigendum' || tLow === 'notification' || tLow === 'order' || tLow === 'results' || tLow === 'merit list' || tLow.length <= 15) {
          score -= 50; // Penalize junk/generic titles heavily
      }
    if (payload.sourceUrl && this.isValidUrl(payload.sourceUrl)) score += 10;

    // Feed specific scoring (80 points max)
    switch (type) {
      case 'JOB':
        if (payload.organization && payload.organization !== 'Unknown') score += 20;
        if (payload.applicationEnd) score += 20;
        if (payload.applyUrl && this.isValidUrl(payload.applyUrl)) score += 20;
        if (payload.qualification && payload.qualification.length > 0) score += 10;
        if (payload.vacancy) score += 10;
        break;
      case 'TENDER':
        if (payload.tenderNumber) score += 20;
        if (payload.organization || payload.department) score += 20;
        if (payload.applicationEnd) score += 20; // Closing date
        if (payload.notificationUrl && this.isValidUrl(payload.notificationUrl)) score += 20;
        break;
      case 'ADMISSION':
        if (payload.organization) score += 20; // Institution
        if (payload.course) score += 20;
        if (payload.applicationEnd) score += 20;
        if (payload.applyUrl && this.isValidUrl(payload.applyUrl)) score += 20;
        break;
      case 'RESULT':
        if (payload.examName || payload.title) score += 20;
        if (payload.organization) score += 20;
        if (payload.resultDate || payload.applicationEnd) score += 20;
        if (payload.applyUrl || payload.notificationUrl) score += 20;
        break;
      case 'ADMIT_CARD':
        if (payload.examName || payload.title) score += 20;
        if (payload.examDate || payload.applicationEnd) score += 20;
        if (payload.releaseDate) score += 20;
        if (payload.applyUrl || payload.notificationUrl) score += 20;
        break;
      case 'SCHOLARSHIP':
        if (payload.scheme || payload.title) score += 20;
        if (payload.eligibility) score += 20;
        if (payload.applicationEnd) score += 20;
        if (payload.applyUrl && this.isValidUrl(payload.applyUrl)) score += 20;
        break;
      default:
        // Generic fallback
        if (payload.organization) score += 20;
        if (payload.applicationEnd) score += 20;
        if (payload.applyUrl) score += 20;
        if (payload.notificationUrl) score += 20;
    }
    
    // Cap at 100
    return Math.min(score, 100);
  }

  
  static isValidUrl(urlString: string | undefined): boolean {
    if (!urlString) return false;
    try {
      const url = new URL(urlString);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

      static async detectDuplicates(payload: NormalizedPayload): Promise<{ score: number, duplicateOf?: string, risk: string, existingRecord?: any, inQueue?: boolean }> {
    const hash = this.generateHash(payload);
    
    // 1. Check ingestion queue for exact hash (prevents queue spam)
    const { data: exactQueue } = await supabase
      .from('ingestion_queue')
      .select('id, content_hash')
      .eq('content_hash', hash)
      .limit(1);

    if (exactQueue && exactQueue.length > 0) {
      return { score: 1.0, duplicateOf: exactQueue[0].id, risk: 'EXACT', inQueue: true };
    }

    // Dynamic table routing for canonical check
    let targetTable = 'jobs';
    let applyCol: string | null = 'apply_url';
    let officialCol = 'official_source_url';
    
    if (payload.contentType === 'TENDER') { 
      targetTable = 'tenders'; 
      applyCol = null; 
      officialCol = 'official_source_url';
    } else {
      targetTable = 'jobs';
      applyCol = 'apply_url';
      officialCol = 'official_source_url';
    }

    // LEVEL 1 - DEFINITE DUPLICATE
    // Exact Action URL Match
    if (applyCol && payload.applyUrl) {
      const { data: exactApply } = await supabase.from(targetTable).select('*').eq(applyCol, payload.applyUrl).limit(1);
      if (exactApply && exactApply.length > 0) return { score: 1.0, duplicateOf: exactApply[0].id, risk: 'EXACT', existingRecord: exactApply[0] };
    }

    // Exact Official Source URL Match
    if (payload.notificationUrl) {
       const { data: exactOfficial } = await supabase.from(targetTable).select('*').eq(officialCol, payload.notificationUrl).limit(1);
       if (exactOfficial && exactOfficial.length > 0) return { score: 1.0, duplicateOf: exactOfficial[0].id, risk: 'EXACT', existingRecord: exactOfficial[0] };
    }

    // Exact Identifier Match (Tender Number)
    if (payload.contentType === 'TENDER' && payload.tenderNumber) {
        const { data: exactTender } = await supabase.from('tenders').select('*').eq('tender_number', payload.tenderNumber).limit(1);
        if (exactTender && exactTender.length > 0) return { score: 1.0, duplicateOf: exactTender[0].id, risk: 'EXACT', existingRecord: exactTender[0] };
    }

    // ADVANCED MULTI-SIGNAL DUPLICATE MATCHING (Levels 1-4)
    if (payload.contentType === 'JOB' || payload.contentType === 'PRIVATE_JOB') {
      try {
        // Fetch candidates: via RPC fuzzy match OR by same organization to evaluate manually
        const candidatesMap = new Map();
        
        // 1. Fetch via Postgres Trigram RPC
        const { data: fuzzy } = await supabase.rpc('check_job_duplicates', {
          p_title: payload.title,
          p_organization: payload.organization || '',
          p_apply_url: payload.applyUrl || ''
        });
        if (fuzzy && fuzzy.length > 0) {
           for (const f of fuzzy) candidatesMap.set(f.id, true);
        }
        
        // 2. Fetch by closing date to catch similar titles
        const normClosing = normalizeDate(payload.applicationEnd);
        if (normClosing) {
           const { data: dateMatch } = await supabase.from('jobs').select('id').eq('last_date', normClosing).limit(10);
           if (dateMatch) dateMatch.forEach(d => candidatesMap.set(d.id, true));
        }

        if (candidatesMap.size > 0) {
          const candidateIds = Array.from(candidatesMap.keys());
          const { data: existingJobs } = await supabase.from('jobs').select('*').in('id', candidateIds);
          
          if (existingJobs && existingJobs.length > 0) {
            
            const pNormOrg = normalizeOrg(payload.organization);
            const pNormTitle = normalizeTitle(payload.title);
            const pAdvt = extractAdvtNo(payload.title) || extractAdvtNo(payload.notificationUrl);
            
            let bestMatch = null;
            let highestScore = 0;
            let bestRisk = 'NONE';

            for (const existing of existingJobs) {
              const eNormOrg = normalizeOrg(existing.organization);
              const eNormTitle = normalizeTitle(existing.title);
              const eAdvt = extractAdvtNo(existing.title) || extractAdvtNo(existing.official_source_url);
              const eClosing = normalizeDate(existing.last_date);
              
              let matchScore = 0;
              let matchCount = 0;
                            let sameOrg = pNormOrg && eNormOrg && pNormOrg === eNormOrg;
              let sameClosing = normClosing && eClosing && normClosing === eClosing;
              let sameVacancy = payload.vacancy && existing.vacancies && String(payload.vacancy).trim().toLowerCase() === String(existing.vacancies).trim().toLowerCase();
              
              // EXPLICIT RULE: Same Org + Same Last Date + Same Vacancies = EXACT DUPLICATE
              if (sameOrg && sameClosing && sameVacancy && payload.vacancy !== 'Not Specified' && payload.vacancy !== 'Various') {
                 bestMatch = existing; highestScore = 1.0; bestRisk = 'EXACT'; break;
              }
              
              // SIGNAL: Same Advt Number + Same Org (Level 1)
              if (sameOrg && pAdvt && eAdvt && pAdvt === eAdvt) {
                 bestMatch = existing; highestScore = 1.0; bestRisk = 'EXACT'; break;
              }
              
              if (sameOrg) matchCount++;
              if (pAdvt && eAdvt && pAdvt === eAdvt) matchCount++;
              if (normClosing && eClosing && normClosing === eClosing) matchCount++;
              
              const titleSim = calculateSimilarity(pNormTitle, eNormTitle);
              if (titleSim > 0.8) matchCount++;
              else if (titleSim > 0.5) matchCount += 0.5;
              
              if (payload.vacancy && existing.vacancies === payload.vacancy) matchCount++;
              
              // LEVEL 2: Very High Confidence (Score > 0.85)
              // Requires multiple strong signals
              if (sameOrg && (matchCount >= 3 || (titleSim > 0.7 && normClosing === eClosing))) {
                 matchScore = 0.9;
              } 
              // LEVEL 3: Medium Confidence (Score > 0.65)
              else if (sameOrg && titleSim > 0.5) {
                 matchScore = 0.7;
              }
              // LEVEL 4: Low Confidence (treat as new)
              else {
                 matchScore = titleSim * 0.5; // low score
              }

              if (matchScore > highestScore) {
                 highestScore = matchScore;
                 bestMatch = existing;
                 bestRisk = highestScore >= 0.85 ? 'HIGH' : (highestScore >= 0.65 ? 'POSSIBLE' : 'NONE');
              }
            }

            if (bestMatch && highestScore >= 0.65) {
               return { score: highestScore, duplicateOf: bestMatch.id, risk: bestRisk, existingRecord: bestMatch };
            }
          }
        }
      } catch (err) { console.error("Error in multi-signal matching:", err); }
    }

    return { score: 0, risk: 'NONE' };
  }

  static calculateChangeDiff(existing: any, incoming: NormalizedPayload): any[] {
    const changes = [];
    
    // Abstract date mapping logic
    let existingDate = existing.last_date || existing.closing_date || existing.application_deadline || existing.result_date;
    const oldISO = toSafeISOString(existingDate);
    const oldDate = oldISO ? oldISO.split('T')[0] : null;
    const newISO = toSafeISOString(incoming.applicationEnd);
    const newDate = newISO ? newISO.split('T')[0] : null;
    if (incoming.applicationEnd && oldDate && newDate && oldDate !== newDate) {
      changes.push({ field: 'deadline_date', old_value: existingDate || 'N/A', new_value: incoming.applicationEnd });
    }

    if (incoming.vacancy && existing.vacancies && existing.vacancies !== incoming.vacancy) {
      changes.push({ field: 'vacancies', old_value: existing.vacancies, new_value: incoming.vacancy });
    }
    
    if (incoming.estimatedValue && existing.estimated_value && existing.estimated_value !== incoming.estimatedValue) {
      changes.push({ field: 'estimated_value', old_value: existing.estimated_value, new_value: incoming.estimatedValue });
    }

    return changes;
  }

  
  static async processSource(adapter: SourceAdapter): Promise<void> {
    const source = adapter.sourceConfig;
    
    // Check previous run for unusual drop logic
    const { data: lastRun } = await supabase
      .from('ingestion_runs')
      .select('items_discovered')
      .eq('source_id', source.id)
      .eq('status', 'SUCCESS')
      .order('started_at', { ascending: false })
      .limit(1)
      .single();

    const { data: runRecord } = await supabase.from('ingestion_runs').insert({
      source_id: source.id,
      status: 'RUNNING'
    }).select('id').single();

    let itemsDiscovered = 0;
    let itemsExtracted = 0;
    let itemsValidated = 0;
    let itemsNew = 0;
    let itemsDuplicate = 0;
    let itemsChanged = 0;
    let itemsMissingLink = 0;
    let itemsInvalidLink = 0;
    let itemsLowQuality = 0;
    let errors = 0;
    let warnings = 0;
    const processStartTime = Date.now();
    let aiRewritesCount = 0;

    try {
      const rawItems = await adapter.discover();
      itemsDiscovered = rawItems.length;
      
      
      // Structure change and drop check
      if (lastRun && lastRun.items_discovered > 10) {
         if (itemsDiscovered === 0) {
             throw new Error("STRUCTURE_CHANGED: Unusual extraction drop detected. Previous run yielded records but current yielded 0.");
         }
         if (itemsDiscovered < (lastRun.items_discovered * 0.3)) {
             throw new Error("EXTRACTION_DROP_WARNING: Extraction suddenly dropped by over 70%.");
         }
      }


      for (const raw of rawItems) {
        try {
          const fetched = await adapter.fetch(raw);
          const extracted = await adapter.extract(fetched);
          itemsExtracted++;
          
          const normalized = await adapter.normalize(extracted);
          const validation = adapter.validate(normalized);
          
          let finalStatus = 'NEW';
          // In 100% automated mode: Clean, valid feeds remain 'NEW' to trigger instant AI rewriting and auto-approval.

          // --- JOBASSAM PROMOTIONAL FIREWALL ---
          if (source.source_name.toLowerCase().includes('jobassam')) {
             const spamScore = evaluateJobAssamPromotionalContent(normalized, extracted);
             if (spamScore === 'HIGH') {
               finalStatus = 'REJECTED';
               validation.errors.push('BLOCKED_PROMOTIONAL_CONTENT');
             } else if (spamScore === 'MEDIUM') {
               finalStatus = 'PENDING';
               validation.warnings.push('POSSIBLE_PROMOTIONAL_CONTENT');
             }
          }
          // -------------------------------------
          
          // --- EXPIRATION CHECK ---
          if (normalized.applicationEnd) {
             const parsedDate = parseFlexibleDate(normalized.applicationEnd);
             if (parsedDate) {
                 const today = new Date();
                 today.setHours(0, 0, 0, 0);
                 if (parsedDate < today) {
                    finalStatus = 'REJECTED';
                    validation.errors.push('EXPIRED_LAST_DATE');
                 }
             }
          }
          // -------------------------------------

          if (!normalized.sourceUrl) {
            validation.errors.push('MISSING_LINK');
            itemsMissingLink++;
            finalStatus = 'LOW_QUALITY';
          } else if (!this.isValidUrl(normalized.sourceUrl)) {
            validation.errors.push('INVALID_LINK');
            itemsInvalidLink++;
            finalStatus = 'LOW_QUALITY';
          }

          // Feed-specific link requirements
          if (normalized.contentType === 'JOB' && !normalized.applyUrl) {
            if (normalized.notificationUrl) {
              validation.warnings.push('MISSING_APPLY_LINK_BUT_HAS_PDF');
            } else {
              validation.warnings.push('MISSING_APPLY_LINK');
              if (finalStatus !== 'LOW_QUALITY') {
                  finalStatus = 'LOW_QUALITY';
                  itemsMissingLink++;
              }
            }
          }
          if (normalized.contentType === 'TENDER' && !normalized.notificationUrl) {
              validation.warnings.push('MISSING_DOCUMENT_LINK');
          }
 else if (!this.isValidUrl(normalized.sourceUrl)) {
            validation.errors.push('INVALID_LINK');
            itemsInvalidLink++;
            finalStatus = 'LOW_QUALITY';
          }

          if (!validation.isValid) {
            errors++;
            finalStatus = 'FAILED';
          } else {
            itemsValidated++;
          }

          const dupCheck = await this.detectDuplicates(normalized);
          if (dupCheck.inQueue) {
             itemsDuplicate++;
             continue; // Silently skip unchanged queue duplicates
          }

          const qualityScore = this.calculateQualityScore(normalized);
          const hash = this.generateHash(normalized);
          let changeDiff: any[] = [];

          if (dupCheck.risk === 'EXACT' || dupCheck.risk === 'HIGH') {
             if (dupCheck.existingRecord) {
                changeDiff = this.calculateChangeDiff(dupCheck.existingRecord, normalized);
                if (changeDiff.length > 0) {
                   finalStatus = 'CHANGE_DETECTED';
                   itemsChanged++;
                } else if (source.is_official && dupCheck.existingRecord.verification_status !== 'VERIFIED') {
                   finalStatus = 'DUPLICATE_RISK';
                   itemsDuplicate++;
                } else {
                   itemsDuplicate++;
                   continue; // Exact match, no changes, ignore safely
                }
             } else {
                finalStatus = 'DUPLICATE_RISK';
                itemsDuplicate++;
             }
          } else if (dupCheck.risk === 'POSSIBLE') {
             finalStatus = 'POSSIBLE_MATCH';
             itemsDuplicate++;
          }

          if (qualityScore < 20 && finalStatus !== 'CHANGE_DETECTED' && finalStatus !== 'FAILED') {
             finalStatus = 'LOW_QUALITY';
             itemsLowQuality++;
          }
          
          if (finalStatus === 'NEW' || finalStatus === 'VERIFICATION_PENDING') {
             itemsNew++;
          }

          if (validation.warnings.length > 0) warnings += validation.warnings.length;

          const { data: qItem } = await supabase.from('ingestion_queue').insert({
            source_id: source.id,
            content_type: normalized.contentType,
            external_id: normalized.externalId,
            source_url: normalized.sourceUrl,
            title: normalized.title,
            normalized_payload: normalized,
            raw_payload: extracted,
            content_hash: hash,
            status: finalStatus,
            quality_score: qualityScore,
            duplicate_score: dupCheck.score,
            duplicate_of: dupCheck.duplicateOf,
            change_diff: changeDiff.length > 0 ? changeDiff : null,
            validation_errors: validation.errors,
            validation_warnings: validation.warnings
            }).select('id').single();

            if (qItem && finalStatus === 'NEW' && qualityScore >= 20) {
              try {
                let aiRewritten = false;
                const canAiRewrite = aiRewritesCount < 3 && (Date.now() - processStartTime < 42000);
                if (canAiRewrite) {
                  aiRewritesCount++;
                  console.log(`Rewriting ${normalized.contentType} with Gemini: ` + normalized.title);
                  try {
                    const aiData = await rewriteJobWithGemini(normalized.description || normalized.title, normalized.contentType);
                    normalized.unique_description = aiData.unique_description;
                    normalized.unique_description_assamese = aiData.unique_description_assamese;
                    normalized.vacancy = aiData.vacancies || normalized.vacancy;
                    normalized.location = aiData.district || normalized.location;
                    normalized.qualification = aiData.qualification || normalized.qualification;
                    normalized.category = aiData.category || normalized.category;
                    normalized.age_limit = aiData.ageLimit || normalized.age_limit;
                    if (aiData.apply_url && !normalized.applyUrl) normalized.applyUrl = aiData.apply_url;
                    if (aiData.official_pdf_url && !normalized.notificationUrl) normalized.notificationUrl = aiData.official_pdf_url;
                    aiRewritten = true;
                  } catch(aiErr) {
                    console.error('Gemini rewrite failed for auto-approve, using clean deterministic transformer: ' + aiErr);
                  }
                }

                // Guarantee we NEVER publish raw verbatim scraped HTML from external sources
                if (!aiRewritten) {
                  const transformed = transformScrapedJobToOriginal({
                    title: normalized.title,
                    organization: normalized.organization,
                    vacancies: normalized.vacancy,
                    qualification: normalized.qualification,
                    age_limit: normalized.age_limit,
                    salary: normalized.salary,
                    district: normalized.location,
                    last_date: normalized.lastDate,
                    job_type: normalized.job_type,
                    apply_url: normalized.applyUrl,
                    official_pdf_url: normalized.notificationUrl,
                    rawHtml: normalized.description || normalized.unique_description || ''
                  });
                  normalized.unique_description = transformed.unique_description;
                  normalized.unique_description_assamese = transformed.unique_description_assamese;
                }

                await supabase.from('ingestion_queue').update({ normalized_payload: normalized }).eq('id', qItem.id);
                await approveQueueItemAction(qItem.id, 'NEW');
                console.log(`Auto-approved high-quality ${normalized.contentType}: ` + normalized.title);
              } catch (e) {
                console.error('Auto-approve failed: ' + e);
              }
            }

        } catch (itemErr) {
          console.error("Item processing error", itemErr);
          errors++;
        }
      }

      if (runRecord) {
        await supabase.from('ingestion_runs').update({
          status: 'SUCCESS',
          finished_at: new Date().toISOString(),
          items_discovered: itemsDiscovered,
          items_extracted: itemsExtracted,
          items_validated: itemsValidated,
          items_new: itemsNew,
          items_duplicate: itemsDuplicate,
          items_changed: itemsChanged,
          items_missing_link: itemsMissingLink,
          items_invalid_link: itemsInvalidLink,
          items_low_quality: itemsLowQuality,
          warnings_encountered: warnings,
          duplicates_found: itemsDuplicate,
          errors_encountered: errors
        }).eq('id', runRecord.id);
      }

    
    } catch (runErr: any) {
      console.error(`Source ${source.source_name} failed:`, runErr);
      if (runRecord) {
        const isStructureChange = runErr.message.includes("STRUCTURE_CHANGED");
        await supabase.from('ingestion_runs').update({
          status: isStructureChange ? 'STRUCTURE_CHANGED' : 'FAILED',
          finished_at: new Date().toISOString(),
          run_log: runErr.message,
          items_discovered: itemsDiscovered
        }).eq('id', runRecord.id);
      }
    }

    // Evaluate Source Health
    try {
      const { data: finalRun } = await supabase.from('ingestion_runs').select('status, run_log').eq('id', runRecord?.id).single();
      const finalStatus = finalRun?.status || 'FAILED';
      
      let newHealth = 'HEALTHY';
      // @ts-ignore
      let consecutiveFailures = source.consecutive_failures || 0;
      
      if (finalStatus === 'SUCCESS') {
         consecutiveFailures = 0;
         if (itemsExtracted > 0 && itemsMissingLink > itemsExtracted * 0.5) {
            newHealth = 'WARNING'; // High missing links
         } else if (itemsExtracted > 0 && itemsInvalidLink > itemsExtracted * 0.5) {
            newHealth = 'WARNING'; // High invalid links
         }
      } else {
         consecutiveFailures++;
         if (consecutiveFailures >= 3) {
            newHealth = 'OFFLINE';
         } else {
            newHealth = 'FAILING';
         }
      }
      
      if (source.is_active === false) {
         newHealth = 'DISABLED';
      }

      const sourceUpdates: any = {
        current_health: newHealth,
        consecutive_failures: consecutiveFailures,
        updated_at: new Date().toISOString()
      };
      
      if (finalStatus === 'SUCCESS') {
         sourceUpdates.last_successful_run = new Date().toISOString();
         sourceUpdates.last_error = null;
      } else {
         sourceUpdates.last_failed_run = new Date().toISOString();
         sourceUpdates.last_error = finalRun?.run_log || 'Unknown error';
      }

      await supabase.from('ingestion_sources').update(sourceUpdates).eq('id', source.id);
    } catch (healthErr) {
       console.error("Failed to update source health", healthErr);
    }

  }

}

