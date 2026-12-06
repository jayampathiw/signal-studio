import type { ManifestT } from './schemas/manifest.v1.ts';
import type { ProjectT } from './schemas/project.v1.ts';

/**
 * Create-time checks that keep a job on the right page: two pages (France
 * Aujourd'hui, Vivere in Italia) share one desk and one queue, so a job
 * meant for one must never be created on the other. The publish-time half
 * (the token's page equals the project's page) is
 * `@signal-studio/providers/facebook-page`.
 */

// The AI labels each language's pages print; any of them in another
// language's caption means the job is on the wrong page.
const AI_LABELS: Record<string, string[]> = {
  fr: ['images générées par ia', 'visualisation ia'],
  it: ['immagini generate con ia', 'visualizzazione ia'],
};

// Common words of one language that the other never uses, for captions
// without an AI label. A rough check, not a language detector.
const FUNCTION_WORDS: Record<string, Set<string>> = {
  fr: new Set([
    'les',
    'des',
    'est',
    'dans',
    'avec',
    'pour',
    'qui',
    'une',
    'du',
    'au',
    'aux',
    'vous',
    'nous',
    'sont',
    'cette',
    'ce',
    'mais',
    'leur',
  ]),
  it: new Set([
    'gli',
    'della',
    'delle',
    'degli',
    'nel',
    'nella',
    'è',
    'con',
    'per',
    'che',
    'sono',
    'questo',
    'questa',
    'anche',
    'non',
    'dei',
    'alla',
  ]),
};

function captionText(manifest: ManifestT): string {
  const c = manifest.captions ?? {};
  return [
    c.facebook,
    c.facebook_question,
    c.instagram,
    c.youtube_description,
    manifest.end_card?.disclosure,
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

function wordCount(text: string, words: Set<string>): number {
  return text.split(/[^\p{L}]+/u).filter((w) => words.has(w)).length;
}

function languageProblem(manifest: ManifestT, language: string): string | null {
  const text = captionText(manifest);
  if (!text) return null;
  for (const [lang, labels] of Object.entries(AI_LABELS)) {
    if (lang === language) continue;
    const found = labels.find((l) => text.includes(l));
    if (found) {
      return `the caption has "${found}" (${lang}), but this project's captions are in "${language}"`;
    }
  }
  const own = FUNCTION_WORDS[language];
  if (!own) return null;
  const ownCount = wordCount(text, own);
  for (const [lang, words] of Object.entries(FUNCTION_WORDS)) {
    if (lang === language) continue;
    const foreign = wordCount(text, words);
    if (foreign >= 4 && foreign > ownCount * 2) {
      return `the caption reads as "${lang}", but this project's captions are in "${language}"`;
    }
  }
  return null;
}

/**
 * Returns why `manifest` can't be created on `project` (empty when it can).
 * `others` are the org's other projects, whose `refPrefix`es this job's
 * projectRef must not carry. `gatesGiven` is false when the caller left
 * `gates` out (the project's default then applies, see `withDefaultGates`).
 */
export function checkJobForProject(
  manifest: ManifestT,
  project: ProjectT,
  others: ProjectT[],
  gatesGiven: boolean,
): string[] {
  const problems: string[] = [];
  if (gatesGiven && manifest.gates.length === 0 && manifest.publish.length > 0) {
    problems.push(
      "gates: [] with publish would post with no review; leave gates out to use the project's review gates, or set publish: [] for a review-only job",
    );
  }
  if (manifest.publish.length > 0 && manifest.gates.length === 0 && project.gates.length === 0) {
    problems.push(
      `project "${project.slug}" has no review gates, so this job would post unreviewed; add gates`,
    );
  }
  const ref = manifest.projectRef;
  for (const other of others) {
    if (other.slug === project.slug || !other.refPrefix) continue;
    if (ref.toUpperCase().startsWith(other.refPrefix.toUpperCase())) {
      problems.push(
        `projectRef "${ref}" is a ${other.displayName ?? other.slug} reference (${other.refPrefix}), not ${project.displayName ?? project.slug}${project.refPrefix ? ` (${project.refPrefix})` : ''}`,
      );
    }
  }
  if (project.language) {
    const problem = languageProblem(manifest, project.language);
    if (problem) problems.push(`Wrong page? ${problem}`);
  }
  return problems;
}

// A job that leaves `gates` out gets the project's, so get_job shows the
// review it will really stop at.
export function withDefaultGates(manifest: ManifestT, project: ProjectT): ManifestT {
  return { ...manifest, gates: [...project.gates] };
}
