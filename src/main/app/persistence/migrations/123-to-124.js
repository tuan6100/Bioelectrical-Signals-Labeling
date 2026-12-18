import { encodeSamplesToFloat32Blob } from "../../domain/utils/samples-blob.util.js";

export function migrate123to124(db) {
    try {
        db.pragma('legacy_alter_table = ON');
        db.pragma('foreign_keys = OFF');

        db.transaction(() => {
            db.exec(`
                ALTER TABLE channels RENAME TO channels_old;

                CREATE TABLE channels (
                    channel_id INTEGER PRIMARY KEY NOT NULL,
                    session_id INTEGER NOT NULL,
                    channel_number INTEGER NOT NULL,
                    data_type TEXT,
                    raw_samples_uv BLOB NOT NULL,
                    sampling_frequency_khz REAL,
                    subsampled_khz REAL,
                    duration_ms REAL,
                    double_checked INTEGER DEFAULT NULL CHECK (double_checked IS NULL OR double_checked IN (0,1)),
                    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
                );
            `);

            const channelIds = db
                .prepare('SELECT channel_id FROM channels_old ORDER BY channel_id')
                .all();

            const selectOneStmt = db.prepare(`
                SELECT
                    channel_id,
                    session_id,
                    channel_number,
                    data_type,
                    raw_samples_uv,
                    sampling_frequency_khz,
                    subsampled_khz,
                    duration_ms,
                    double_checked
                FROM channels_old
                WHERE channel_id = ?
            `);

            const insertStmt = db.prepare(`
                INSERT INTO channels (
                    channel_id,
                    session_id,
                    channel_number,
                    data_type,
                    raw_samples_uv,
                    sampling_frequency_khz,
                    subsampled_khz,
                    duration_ms,
                    double_checked
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);

            let migratedCount = 0;
            for (const { channel_id } of channelIds) {
                const row = selectOneStmt.get(channel_id);
                if (!row) continue;
                const blob = encodeSamplesToFloat32Blob(row.raw_samples_uv);
                insertStmt.run(
                    row.channel_id,
                    row.session_id,
                    row.channel_number,
                    row.data_type,
                    blob,
                    row.sampling_frequency_khz,
                    row.subsampled_khz,
                    row.duration_ms,
                    row.double_checked
                );
                migratedCount++;
            }

            const oldTotal = db.prepare('SELECT COUNT(*) AS cnt FROM channels_old').get().cnt;
            const newTotal = db.prepare('SELECT COUNT(*) AS cnt FROM channels').get().cnt;
            if (oldTotal !== newTotal || migratedCount !== oldTotal) {
                throw new Error(
                    `Migration 123->124 integrity check failed: channels_old=${oldTotal}, channels=${newTotal}, migrated=${migratedCount}`
                );
            }

            db.exec(`
                CREATE INDEX IF NOT EXISTS channel_session_channel_number_idx ON channels(session_id, channel_number);
                DROP TABLE channels_old;
            `);
            db.setVersion(124);
        })();
    } finally {
        db.pragma('legacy_alter_table = OFF');
        db.pragma('foreign_keys = ON');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.exec('VACUUM');
    }
}
