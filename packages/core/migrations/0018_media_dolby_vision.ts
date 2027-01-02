// `media_json` (0016) had `video.hdr: 'dv'` and `video.dvProfile` for a Dolby
// Vision source. It is now `video.dolbyVision: { profile? }`, and `hdr` says what
// the picture is without it, which those rows don't tell
// (okf:architecture/playback-session). Same rules as 0001: erasable TypeScript
// only, never import from src/.
import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE playback_sessions
    SET media_json = json_set(
      json_remove(media_json, '$.video.hdr', '$.video.dvProfile'),
      '$.video.dolbyVision',
      json(CASE WHEN json_extract(media_json, '$.video.dvProfile') IS NULL THEN '{}'
        ELSE json_object('profile', json_extract(media_json, '$.video.dvProfile')) END))
    WHERE json_extract(media_json, '$.video.hdr') = 'dv'`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE playback_sessions
    SET media_json = json_set(
      json_remove(media_json, '$.video.dolbyVision'),
      '$.video.hdr', 'dv',
      '$.video.dvProfile', json_extract(media_json, '$.video.dolbyVision.profile'))
    WHERE json_extract(media_json, '$.video.dolbyVision') IS NOT NULL`.execute(db);
}
