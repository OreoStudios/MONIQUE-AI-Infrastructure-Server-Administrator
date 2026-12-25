package fr.oreostudios.monique.pods;

import fr.oreostudios.monique.pods.PodModels.CreatePod;
import fr.oreostudios.monique.security.SecretCipher;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

class PodServiceTest {
    JdbcTemplate jdbc;
    PodService service;

    @BeforeEach void setup() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", "");
        jdbc = new JdbcTemplate(source);
        String schema;
        try (var in = getClass().getResourceAsStream("/schema.sql")) { schema = new String(in.readAllBytes(), StandardCharsets.UTF_8); }
        schema = schema.replaceAll("(?m)^--[^\\r\\n]*", "").replace("TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE")
            .replace("CREATE UNIQUE INDEX IF NOT EXISTS command_jobs_running_pod ON command_jobs(pod_id) WHERE status = 'RUNNING';", "");
        for (String sql : schema.split(";")) if (!sql.isBlank()) jdbc.execute(sql);
        var cipher = new SecretCipher(Base64.getEncoder().encodeToString(new byte[32]));
        service = new PodService(jdbc, cipher);
    }

    private CreatePod pod(String name, boolean autonomous) {
        return new CreatePod(name, "127.0.0.1", 22, "operator", "PASSWORD", "secret", List.of(), autonomous);
    }

    @Test void autonomousDefaultsFalseWhenOmitted() {
        var created = service.create(pod("default-pod", false));
        assertFalse(created.autonomousEnabled());
    }

    @Test void listAutonomousDueRespectsIntervalAndLastRun() {
        var enabled = service.create(pod("enabled-pod", true));
        service.create(pod("disabled-pod", false));

        // Never run before: due immediately.
        assertEquals(List.of(enabled.id()), service.listAutonomousDue(30).stream().map(PodModels.PodView::id).toList());

        // Just ran: not due again within the interval.
        service.markAutonomousRunStarted(enabled.id());
        assertTrue(service.listAutonomousDue(30).isEmpty());

        // Simulate the interval having elapsed.
        jdbc.update("UPDATE pods SET autonomous_last_run = NOW() - INTERVAL '31' MINUTE WHERE id = ?", enabled.id());
        assertEquals(List.of(enabled.id()), service.listAutonomousDue(30).stream().map(PodModels.PodView::id).toList());
    }

    @Test void setAutonomousEnabledTogglesAndAudits() {
        var created = service.create(pod("toggle-pod", false));
        service.setAutonomousEnabled(created.id(), true);
        assertTrue(service.find(created.id()).autonomousEnabled());
        Integer audited = jdbc.queryForObject(
            "SELECT count(*) FROM audit_events WHERE pod_id = ? AND event = 'POD_AUTONOMOUS_ENABLED'", Integer.class, created.id());
        assertEquals(1, audited);
    }
}
