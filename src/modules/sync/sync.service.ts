import type { Db } from '@/db/db';
import type { PushBody } from '@/modules/sync/sync.schema';

export interface PullOptions {
  attemptCursor?: number;
  attemptLimit?: number;
}

export class SyncService {
  /**
   * Permanently removes only the authenticated student's learning progress.
   * Content, account identity, sessions and preferences are intentionally kept.
   */
  async resetProgress(db: Db, userId: string) {
    return db.transaction(async (tx) => {
      await tx.query('DELETE FROM user_exam_responses WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM user_exam_sessions WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM user_attempts WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM user_bookmarks WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM user_review_flags WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM user_topic_progress WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM user_sync_cursors WHERE user_id = $1', [userId]);
      return { reset: true };
    });
  }

  async pull(db: Db, userId: string, since?: string, options?: PullOptions) {
    const serverTime = new Date().toISOString();
    const sinceDate = since ? new Date(since) : null;
    const useAttemptCursor = options?.attemptCursor !== undefined;
    const attemptCursor = options?.attemptCursor ?? 0;
    const attemptLimit = options?.attemptLimit ?? 500;

    const [
      bookmarks,
      reviewFlags,
      topicProgress,
      attempts,
      examSessions,
      examResponses,
      preferences,
    ] = await Promise.all([
      db.query<{
        question_id: string;
        created_at: Date;
        updated_at: Date;
        deleted_at: Date | null;
      }>(
        sinceDate
          ? `SELECT question_id, created_at, updated_at, deleted_at
             FROM user_bookmarks WHERE user_id = $1 AND updated_at > $2`
          : `SELECT question_id, created_at, updated_at, deleted_at
             FROM user_bookmarks WHERE user_id = $1`,
        sinceDate ? [userId, sinceDate] : [userId],
      ),
      db.query<{
        question_id: string;
        flag_type: string;
        created_at: Date;
        updated_at: Date;
        deleted_at: Date | null;
      }>(
        sinceDate
          ? `SELECT question_id, flag_type, created_at, updated_at, deleted_at
             FROM user_review_flags WHERE user_id = $1 AND updated_at > $2`
          : `SELECT question_id, flag_type, created_at, updated_at, deleted_at
             FROM user_review_flags WHERE user_id = $1`,
        sinceDate ? [userId, sinceDate] : [userId],
      ),
      db.query<{
        topic_id: string;
        covered: boolean;
        updated_at: Date;
      }>(
        sinceDate
          ? `SELECT topic_id, covered, updated_at
             FROM user_topic_progress WHERE user_id = $1 AND updated_at > $2`
          : `SELECT topic_id, covered, updated_at
             FROM user_topic_progress WHERE user_id = $1`,
        sinceDate ? [userId, sinceDate] : [userId],
      ),
      db.query<{
        client_attempt_id: string;
        question_id: string;
        paper_code: string;
        response_json: string;
        correct: boolean | null;
        created_at: Date;
        sync_seq?: string;
      }>(
        useAttemptCursor
          ? `SELECT client_attempt_id, question_id, paper_code, response_json, correct, created_at, sync_seq
             FROM user_attempts WHERE user_id = $1 AND sync_seq > $2
             ORDER BY sync_seq ASC
             LIMIT $3`
          : sinceDate
            ? `SELECT client_attempt_id, question_id, paper_code, response_json, correct, created_at
               FROM user_attempts WHERE user_id = $1 AND created_at > $2
               ORDER BY created_at ASC`
            : `SELECT client_attempt_id, question_id, paper_code, response_json, correct, created_at
               FROM user_attempts WHERE user_id = $1
               ORDER BY created_at ASC`,
        useAttemptCursor
          ? [userId, attemptCursor, attemptLimit + 1]
          : sinceDate
            ? [userId, sinceDate]
            : [userId],
      ),
      db.query<{
        id: string;
        edition_id: string;
        paper_code: string;
        started_at: Date;
        duration_minutes: number;
        state: string;
        submitted_at: Date | null;
        score: number | null;
        max_score: number | null;
        updated_at: Date;
        deleted_at: Date | null;
      }>(
        sinceDate
          ? `SELECT id, edition_id, paper_code, started_at, duration_minutes, state,
                    submitted_at, score, max_score, updated_at, deleted_at
             FROM user_exam_sessions WHERE user_id = $1 AND updated_at > $2`
          : `SELECT id, edition_id, paper_code, started_at, duration_minutes, state,
                    submitted_at, score, max_score, updated_at, deleted_at
             FROM user_exam_sessions WHERE user_id = $1`,
        sinceDate ? [userId, sinceDate] : [userId],
      ),
      db.query<{
        session_id: string;
        question_id: string;
        response_json: string | null;
        marked_for_review: boolean;
        seconds_spent: number;
        updated_at: Date;
      }>(
        sinceDate
          ? `SELECT session_id, question_id, response_json, marked_for_review, seconds_spent, updated_at
             FROM user_exam_responses WHERE user_id = $1 AND updated_at > $2`
          : `SELECT session_id, question_id, response_json, marked_for_review, seconds_spent, updated_at
             FROM user_exam_responses WHERE user_id = $1`,
        sinceDate ? [userId, sinceDate] : [userId],
      ),
      db.query<{
        selected_papers_json: string;
        settings_json: string;
        updated_at: Date;
      }>(
        sinceDate
          ? `SELECT selected_papers_json, settings_json, updated_at
             FROM user_preferences WHERE user_id = $1 AND updated_at > $2`
          : `SELECT selected_papers_json, settings_json, updated_at
             FROM user_preferences WHERE user_id = $1`,
        sinceDate ? [userId, sinceDate] : [userId],
      ),
    ]);

    const attemptsHasMore = useAttemptCursor && attempts.rows.length > attemptLimit;
    const attemptRows = useAttemptCursor ? attempts.rows.slice(0, attemptLimit) : attempts.rows;
    const nextAttemptCursor = useAttemptCursor
      ? attemptRows.length > 0
        ? Number(attemptRows[attemptRows.length - 1]!.sync_seq)
        : attemptCursor
      : undefined;

    return {
      serverTime,
      ...(useAttemptCursor
        ? {
            attemptCursor: nextAttemptCursor,
            attemptsHasMore,
          }
        : {}),
      bookmarks: bookmarks.rows.map((r) => ({
        questionId: r.question_id,
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
      })),
      reviewFlags: reviewFlags.rows.map((r) => ({
        questionId: r.question_id,
        flagType: r.flag_type,
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
      })),
      topicProgress: topicProgress.rows.map((r) => ({
        topicId: r.topic_id,
        covered: r.covered,
        updatedAt: new Date(r.updated_at).toISOString(),
      })),
      attempts: attemptRows.map((r) => ({
        clientAttemptId: r.client_attempt_id,
        questionId: r.question_id,
        paperCode: r.paper_code,
        responseJson: r.response_json,
        correct: r.correct,
        createdAt: new Date(r.created_at).toISOString(),
      })),
      examSessions: examSessions.rows.map((r) => ({
        id: r.id,
        editionId: r.edition_id,
        paperCode: r.paper_code,
        startedAt: new Date(r.started_at).toISOString(),
        durationMinutes: r.duration_minutes,
        state: r.state,
        submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
        score: r.score,
        maxScore: r.max_score,
        updatedAt: new Date(r.updated_at).toISOString(),
        deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
      })),
      examResponses: examResponses.rows.map((r) => ({
        sessionId: r.session_id,
        questionId: r.question_id,
        responseJson: r.response_json,
        markedForReview: r.marked_for_review,
        secondsSpent: r.seconds_spent,
        updatedAt: new Date(r.updated_at).toISOString(),
      })),
      preferences: preferences.rows[0]
        ? {
            selectedPapersJson: preferences.rows[0].selected_papers_json,
            settingsJson: preferences.rows[0].settings_json,
            updatedAt: new Date(preferences.rows[0].updated_at).toISOString(),
          }
        : null,
    };
  }

  async push(db: Db, userId: string, body: PushBody) {
    const serverTime = new Date().toISOString();

    await db.transaction(async (tx) => {
      for (const b of body.bookmarks) {
        await tx.query(
          `INSERT INTO user_bookmarks (user_id, question_id, created_at, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (user_id, question_id) DO UPDATE SET
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE EXCLUDED.updated_at >= user_bookmarks.updated_at`,
          [userId, b.questionId, b.createdAt, b.updatedAt, b.deletedAt ?? null],
        );
      }

      for (const f of body.reviewFlags) {
        await tx.query(
          `INSERT INTO user_review_flags (user_id, question_id, flag_type, created_at, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (user_id, question_id, flag_type) DO UPDATE SET
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE EXCLUDED.updated_at >= user_review_flags.updated_at`,
          [userId, f.questionId, f.flagType, f.createdAt, f.updatedAt, f.deletedAt ?? null],
        );
      }

      for (const t of body.topicProgress) {
        await tx.query(
          `INSERT INTO user_topic_progress (user_id, topic_id, covered, updated_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, topic_id) DO UPDATE SET
             covered = EXCLUDED.covered,
             updated_at = EXCLUDED.updated_at
           WHERE EXCLUDED.updated_at >= user_topic_progress.updated_at`,
          [userId, t.topicId, t.covered, t.updatedAt],
        );
      }

      if (body.attempts.length > 0) {
        await tx.query(
          `INSERT INTO user_sync_cursors (user_id, last_attempt_seq)
           VALUES ($1, 0)
           ON CONFLICT (user_id) DO NOTHING`,
          [userId],
        );
        const cursorRes = await tx.query<{ last_attempt_seq: string }>(
          `SELECT last_attempt_seq FROM user_sync_cursors WHERE user_id = $1 FOR UPDATE`,
          [userId],
        );
        let nextSeq = Number(cursorRes.rows[0]!.last_attempt_seq) + 1;

        for (const a of body.attempts) {
          const insRes = await tx.query<{ client_attempt_id: string }>(
            `INSERT INTO user_attempts
               (user_id, client_attempt_id, question_id, paper_code, response_json, correct, created_at, sync_seq)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (user_id, client_attempt_id) DO NOTHING
             RETURNING client_attempt_id`,
            [
              userId,
              a.clientAttemptId,
              a.questionId,
              a.paperCode,
              a.responseJson,
              a.correct ?? null,
              a.createdAt,
              nextSeq,
            ],
          );
          if (insRes.rows.length > 0) {
            nextSeq += 1;
          }
        }

        await tx.query(
          `UPDATE user_sync_cursors SET last_attempt_seq = $2 WHERE user_id = $1`,
          [userId, nextSeq - 1],
        );
      }

      for (const s of body.examSessions) {
        await tx.query(
          `INSERT INTO user_exam_sessions
             (user_id, id, edition_id, paper_code, started_at, duration_minutes, state,
              submitted_at, score, max_score, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (user_id, id) DO UPDATE SET
             state = EXCLUDED.state,
             submitted_at = COALESCE(EXCLUDED.submitted_at, user_exam_sessions.submitted_at),
             score = COALESCE(EXCLUDED.score, user_exam_sessions.score),
             max_score = COALESCE(EXCLUDED.max_score, user_exam_sessions.max_score),
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE EXCLUDED.updated_at >= user_exam_sessions.updated_at`,
          [
            userId,
            s.id,
            s.editionId,
            s.paperCode,
            s.startedAt,
            s.durationMinutes,
            s.state,
            s.submittedAt ?? null,
            s.score ?? null,
            s.maxScore ?? null,
            s.updatedAt,
            s.deletedAt ?? null,
          ],
        );
      }

      for (const r of body.examResponses) {
        await tx.query(
          `INSERT INTO user_exam_responses
             (user_id, session_id, question_id, response_json, marked_for_review, seconds_spent, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (user_id, session_id, question_id) DO UPDATE SET
             response_json = EXCLUDED.response_json,
             marked_for_review = EXCLUDED.marked_for_review,
             seconds_spent = GREATEST(user_exam_responses.seconds_spent, EXCLUDED.seconds_spent),
             updated_at = EXCLUDED.updated_at
           WHERE EXCLUDED.updated_at >= user_exam_responses.updated_at`,
          [
            userId,
            r.sessionId,
            r.questionId,
            r.responseJson ?? null,
            r.markedForReview,
            r.secondsSpent,
            r.updatedAt,
          ],
        );
      }

      if (body.preferences) {
        const p = body.preferences;
        await tx.query(
          `INSERT INTO user_preferences (user_id, selected_papers_json, settings_json, updated_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id) DO UPDATE SET
             selected_papers_json = EXCLUDED.selected_papers_json,
             settings_json = EXCLUDED.settings_json,
             updated_at = EXCLUDED.updated_at
           WHERE EXCLUDED.updated_at >= user_preferences.updated_at`,
          [userId, p.selectedPapersJson, p.settingsJson, p.updatedAt],
        );
      }
    });

    return {
      serverTime,
      accepted: {
        bookmarks: body.bookmarks.length,
        reviewFlags: body.reviewFlags.length,
        topicProgress: body.topicProgress.length,
        attempts: body.attempts.length,
        examSessions: body.examSessions.length,
        examResponses: body.examResponses.length,
        preferences: body.preferences ? 1 : 0,
      },
    };
  }
}
