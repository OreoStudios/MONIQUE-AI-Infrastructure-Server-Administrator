package fr.oreostudios.monique.ai;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;

/**
 * Persistent recall across conversations and autonomous check-ins. Recency +
 * pod-scoping rather than vector/semantic search: there is no pgvector in the
 * current Postgres image, and for an infra tool's actual needs ("what did we
 * learn about this pod recently, plus anything general") recency is enough to
 * be genuinely useful without new embedding infrastructure.
 */
@Service
public class MemoryService {
    private static final int CAP = 2000;
    private final JdbcTemplate jdbc;

    public MemoryService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public record Memory(UUID id, UUID podId, String source, String content, OffsetDateTime createdAt) { }

    public void record(UUID podId, String source, String content) {
        jdbc.update("INSERT INTO memories(id, pod_id, source, content) VALUES (?, ?, ?, ?)",
            UUID.randomUUID(), podId, source, content);
        jdbc.update("""
            DELETE FROM memories WHERE created_at < (
              SELECT created_at FROM memories ORDER BY created_at DESC LIMIT 1 OFFSET ?
            )
            """, CAP);
    }

    public List<Memory> recallEntries(UUID podId, int limit) {
        if (podId == null) {
            return jdbc.query("SELECT * FROM memories ORDER BY created_at DESC LIMIT ?", this::map, limit);
        }
        return jdbc.query("""
            SELECT * FROM memories WHERE pod_id = ? OR pod_id IS NULL
            ORDER BY (pod_id = ?) DESC, created_at DESC LIMIT ?
            """, this::map, podId, podId, limit);
    }

    /** Rendered for direct inclusion in a prompt; blank when there is nothing to recall. */
    public String recall(UUID podId, int limit) {
        var entries = recallEntries(podId, limit);
        if (entries.isEmpty()) return "";
        StringBuilder out = new StringBuilder();
        for (Memory m : entries) {
            out.append("- [").append(m.source()).append("] ").append(m.content()).append('\n');
        }
        return out.toString();
    }

    private Memory map(java.sql.ResultSet rs, int n) throws java.sql.SQLException {
        return new Memory(
            rs.getObject("id", UUID.class),
            rs.getObject("pod_id", UUID.class),
            rs.getString("source"),
            rs.getString("content"),
            rs.getObject("created_at", OffsetDateTime.class)
        );
    }
}
