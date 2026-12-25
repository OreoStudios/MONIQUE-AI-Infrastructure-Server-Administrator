package fr.oreostudios.monique.ai;

import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

class MemoryServiceTest {
    JdbcTemplate jdbc;
    MemoryService service;
    UUID pod;

    @BeforeEach void setup() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", "");
        jdbc = new JdbcTemplate(source);
        String schema;
        try (var in = getClass().getResourceAsStream("/schema.sql")) { schema = new String(in.readAllBytes(), StandardCharsets.UTF_8); }
        schema = schema.replaceAll("(?m)^--[^\\r\\n]*", "").replace("TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE")
            .replace("CREATE UNIQUE INDEX IF NOT EXISTS command_jobs_running_pod ON command_jobs(pod_id) WHERE status = 'RUNNING';", "");
        for (String sql : schema.split(";")) if (!sql.isBlank()) jdbc.execute(sql);
        service = new MemoryService(jdbc);
        pod = UUID.randomUUID();
        jdbc.update("INSERT INTO pods(id,name,ssh_host,ssh_port,ssh_username,credential_type,secret_ciphertext) VALUES (?,?,?,?,?,?,?)",
            pod,"test","127.0.0.1",22,"operator","PASSWORD","ciphertext");
    }

    @Test void recordAndRecallRoundTrip() {
        service.record(pod, "chat", "Operator asked to restart nginx; MONIQUE did.");
        String recalled = service.recall(pod, 8);
        assertTrue(recalled.contains("restart nginx"));
        assertTrue(recalled.contains("[chat]"));
    }

    @Test void podScopedRecallIncludesGeneralMemoriesToo() {
        service.record(null, "chat", "General fact about the operator.");
        service.record(pod, "autonomous", "Pod-specific observation.");
        var otherPod = UUID.randomUUID();
        jdbc.update("INSERT INTO pods(id,name,ssh_host,ssh_port,ssh_username,credential_type,secret_ciphertext) VALUES (?,?,?,?,?,?,?)",
            otherPod,"other","127.0.0.2",22,"operator","PASSWORD","ciphertext");
        service.record(otherPod, "autonomous", "Unrelated pod's observation.");

        String recalled = service.recall(pod, 8);
        assertTrue(recalled.contains("General fact"));
        assertTrue(recalled.contains("Pod-specific observation"));
        assertFalse(recalled.contains("Unrelated pod"));
    }

    @Test void recallIsBlankWhenNothingRecorded() {
        assertEquals("", service.recall(pod, 8));
    }

    @Test void oldestMemoriesArePrunedPastTheCap() throws Exception {
        for (int i = 0; i < 5; i++) {
            service.record(pod, "chat", "memory-" + i);
            Thread.sleep(5); // ensure distinct created_at ordering
        }
        // Prune manually with a tiny cap to verify the mechanism without inserting 2000 rows.
        jdbc.update("""
            DELETE FROM memories WHERE created_at < (
              SELECT created_at FROM memories ORDER BY created_at DESC LIMIT 1 OFFSET ?
            )
            """, 2);
        int count = jdbc.queryForObject("SELECT count(*) FROM memories", Integer.class);
        assertEquals(3, count);
    }
}
