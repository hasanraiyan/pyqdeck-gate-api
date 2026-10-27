import { describe, expect, it } from 'vitest';
import {
  buildManifest,
  clampBox,
  mergePageCrops,
  paddedBox,
  suggestAssetId,
  validateAssetId,
  workspaceCounts,
} from '@/studio/model';
import type { StudioCrop, StudioPage, StudioWorkspace } from '@/studio/types';

const now = '2026-01-01T00:00:00.000Z';

function crop(patch: Partial<StudioCrop> = {}): StudioCrop {
  return {
    id: 'p01-c1',
    page: 1,
    source: 'auto',
    box: [10, 10, 110, 60],
    contentBox: [10, 10, 110, 60],
    file: 'work/studio/cs-2026/pages/page-01/crops/crop-1.png',
    width: 100,
    height: 50,
    decision: 'pending',
    createdAt: now,
    ...patch,
  };
}

function page(patch: Partial<StudioPage> = {}): StudioPage {
  return {
    n: 1,
    folder: 'work/studio/cs-2026/pages/page-01',
    image: 'work/studio/cs-2026/pages/page-01/page.png',
    width: 600,
    height: 800,
    nativeText: '',
    detections: [],
    crops: [],
    ...patch,
  };
}

function workspace(patch: Partial<StudioWorkspace> = {}): StudioWorkspace {
  return {
    version: 1,
    id: 'cs-2026',
    paper: 'CS',
    year: 2026,
    title: 'CS 2026',
    status: 'review',
    createdAt: now,
    updatedAt: now,
    source: { type: 'url' },
    pdf: 'work/studio/cs-2026/source.pdf',
    outdir: 'work/studio/cs-2026/pages',
    options: {
      scale: 2,
      ocr: true,
      detect: true,
      crop: true,
      conf: 0.25,
      padding: 15,
      psm: 3,
    },
    pages: [],
    assets: [],
    ...patch,
  };
}

describe('clampBox / paddedBox', () => {
  it('orders the corners and keeps them inside the page', () => {
    expect(clampBox([500, 700, -20, 900], 600, 800)).toEqual([0, 700, 500, 800]);
  });

  it('adds padding but never outside the page', () => {
    expect(paddedBox([5, 5, 595, 795], 600, 800, 15)).toEqual([0, 0, 600, 800]);
    expect(paddedBox([100, 100, 200, 200], 600, 800, 15)).toEqual([85, 85, 215, 215]);
  });
});

describe('suggestAssetId', () => {
  it('uses paper, year, set and question number', () => {
    expect(suggestAssetId({ paper: 'ME', year: 2021, set: 2 }, { page: 4, questionNo: 7, kind: 'figure' }, [])).toBe(
      'me21s2_q07',
    );
  });

  it('falls back to the page number when the question is unknown', () => {
    expect(suggestAssetId({ paper: 'CS', year: 2025 }, { page: 12, kind: 'figure' }, [])).toBe('cs25_p12');
  });

  it('numbers option images with letters and tables/notes separately', () => {
    expect(suggestAssetId({ paper: 'CS', year: 2025 }, { page: 1, questionNo: 3, kind: 'option' }, [])).toBe(
      'cs25_q03_a',
    );
    expect(
      suggestAssetId({ paper: 'CS', year: 2025 }, { page: 1, questionNo: 3, kind: 'option' }, ['cs25_q03_a']),
    ).toBe('cs25_q03_b');
    expect(suggestAssetId({ paper: 'CS', year: 2025 }, { page: 1, questionNo: 3, kind: 'table' }, [])).toBe(
      'cs25_q03_t1',
    );
    expect(suggestAssetId({ paper: 'CS', year: 2025 }, { page: 1, questionNo: 3, kind: 'note' }, [])).toBe(
      'cs25_q03_n1',
    );
  });

  it('adds a suffix when the plain figure id is taken', () => {
    expect(suggestAssetId({ paper: 'CS', year: 2025 }, { page: 1, questionNo: 3, kind: 'figure' }, ['cs25_q03'])).toBe(
      'cs25_q03_b',
    );
  });
});

describe('mergePageCrops', () => {
  it('keeps the decision when the regenerated box is the same', () => {
    const old = crop({ decision: 'accepted', kind: 'table', questionNo: 4, alt: 'truth table' });
    const merged = mergePageCrops([page({ crops: [old] })], [page({ crops: [crop()] })]);
    expect(merged[0]?.crops[0]).toMatchObject({
      decision: 'accepted',
      kind: 'table',
      questionNo: 4,
      alt: 'truth table',
    });
  });

  it('drops the decision when the box moved', () => {
    const old = crop({ decision: 'rejected' });
    const moved = crop({ box: [20, 20, 120, 70], contentBox: [20, 20, 120, 70] });
    const merged = mergePageCrops([page({ crops: [old] })], [page({ crops: [moved] })]);
    expect(merged[0]?.crops[0]?.decision).toBe('pending');
  });

  it('keeps manual crops when detection finds nothing this time', () => {
    const manual = crop({ id: 'p01-m1', source: 'manual', decision: 'accepted' });
    const merged = mergePageCrops([page({ crops: [manual] })], [page({ crops: [] })]);
    expect(merged[0]?.crops).toHaveLength(1);
    expect(merged[0]?.crops[0]?.id).toBe('p01-m1');
  });

  it('keeps saved assets and drops untouched auto candidates', () => {
    const saved = crop({ id: 'p01-c1', assetId: 'cs26_q01', decision: 'accepted' });
    const untouched = crop({ id: 'p01-c2', box: [200, 200, 300, 300] });
    const merged = mergePageCrops([page({ crops: [saved, untouched] })], [page({ crops: [] })]);
    expect(merged[0]?.crops.map((item) => item.id)).toEqual(['p01-c1']);
  });

  it('never moves an asset to a different rectangle', () => {
    const saved = crop({ assetId: 'cs26_q01', decision: 'accepted', box: [10, 10, 110, 60] });
    const moved = crop({ box: [30, 30, 130, 80], contentBox: [30, 30, 130, 80] });
    const merged = mergePageCrops([page({ crops: [saved] })], [page({ crops: [moved] })]);
    expect(merged[0]?.crops[0]?.box).toEqual([10, 10, 110, 60]);
    expect(merged[0]?.crops[0]?.assetId).toBe('cs26_q01');
  });
});

describe('workspaceCounts / buildManifest', () => {
  it('counts crops and assets', () => {
    const counts = workspaceCounts(
      workspace({
        pages: [
          page({
            crops: [
              crop({ decision: 'accepted' }),
              crop({ id: 'p01-c2', decision: 'rejected' }),
              crop({ id: 'p01-c3' }),
            ],
            detectError: 'python missing',
          }),
        ],
        assets: [],
      }),
    );
    expect(counts).toMatchObject({
      pages: 1,
      crops: 3,
      accepted: 1,
      rejected: 1,
      pending: 1,
      pagesWithDetectError: 1,
    });
  });

  it('sorts assets by id in the handoff manifest', () => {
    const manifest = buildManifest(
      workspace({
        pages: [page({ n: 2, nativeText: 'Q1. Which sort is stable?' })],
        assets: [
          {
            assetId: 'cs26_q02',
            cropId: 'p01-c2',
            page: 1,
            kind: 'figure',
            box: [0, 0, 10, 10],
            file: 'public/images/cs26_q02.png',
            url: '/static/images/cs26_q02.png',
            width: 10,
            height: 10,
            addedAt: now,
          },
          {
            assetId: 'cs26_q01',
            cropId: 'p01-c1',
            page: 1,
            kind: 'figure',
            box: [0, 0, 10, 10],
            file: 'public/images/cs26_q01.png',
            url: '/static/images/cs26_q01.png',
            width: 10,
            height: 10,
            addedAt: now,
          },
        ],
      }),
    );
    expect(manifest.assets.map((asset) => asset.assetId)).toEqual(['cs26_q01', 'cs26_q02']);
    expect(manifest.pages).toHaveLength(1);
    expect(manifest.pages[0]).toMatchObject({
      n: 2,
      textFile: 'work/studio/cs-2026/pages/page-01/text.txt',
      nativeText: 'Q1. Which sort is stable?',
    });
  });
});

describe('validateAssetId', () => {
  it('accepts the ids the studio generates', () => {
    expect(validateAssetId('me21s2_q07_b')).toBe('me21s2_q07_b');
  });

  it('rejects unsafe ids', () => {
    expect(() => validateAssetId('../evil')).toThrow();
    expect(() => validateAssetId('Has Spaces')).toThrow();
  });
});
