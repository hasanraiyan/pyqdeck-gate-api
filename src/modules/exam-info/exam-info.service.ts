import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '@/common/errors/app-error';
import { ExamInfoSchema, type ExamInfo } from '@/modules/exam-info/exam-info.schema';

const DEFAULT_EXAM_YEAR = 2027;

/**
 * Loads, validates, and caches versioned exam-info JSON files from
 * `content/exam-info/<year>.json`.
 */
export class ExamInfoService {
  private readonly cache = new Map<number, ExamInfo>();

  constructor(
    private readonly dir: string = path.resolve(process.cwd(), 'content', 'exam-info'),
  ) {}

  get(year: number = DEFAULT_EXAM_YEAR): ExamInfo {
    const cached = this.cache.get(year);
    if (cached) return cached;

    const filePath = path.join(this.dir, `${year}.json`);
    if (!fs.existsSync(filePath)) {
      throw new AppError(404, 'not_found', `Exam info for GATE ${year} was not found.`);
    }

    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    const parsed = ExamInfoSchema.parse(raw);
    this.cache.set(year, parsed);
    return parsed;
  }
}
