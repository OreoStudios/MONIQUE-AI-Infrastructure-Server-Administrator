package fr.oreostudios.monique.ai;

import fr.oreostudios.monique.execution.CommandService;
import fr.oreostudios.monique.execution.SshExecutor;
import fr.oreostudios.monique.pods.PodModels.CreatePod;
import fr.oreostudios.monique.pods.PodModels.PodView;
import fr.oreostudios.monique.pods.PodService;
import fr.oreostudios.monique.security.SecretCipher;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class AutonomousOperatorServiceTest {
    JdbcTemplate jdbc;
    CommandService commands;
    PodService podsService;
    AssistantPreferences preferences;
    MemoryService memory;
    CodexClient codex;
    AutonomousOperatorService autonomous;
    UUID podId;

    @BeforeEach void setup() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", "");
        jdbc = new JdbcTemplate(source);
        String schema;
        try (var in = getClass().getResourceAsStream("/schema.sql")) { schema = new String(in.readAllBytes(), StandardCharsets.UTF_8); }
        schema = schema.replaceAll("(?m)^--[^\\r\\n]*", "").replace("TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE")
            .replace("CREATE UNIQUE INDEX IF NOT EXISTS command_jobs_running_pod ON command_jobs(pod_id) WHERE status = 'RUNNING';", "");
        for (String sql : schema.split(";")) if (!sql.isBlank()) jdbc.execute(sql);
        var cipher = new SecretCipher(Base64.getEncoder().encodeToString(new byte[32]));
        var ssh = mock(SshExecutor.class);
        when(ssh.run(any(), any(), anyInt())).thenReturn(new SshExecutor.Result("SUCCEEDED", 0, "ok"));
        // trustOnFirstUse=true: unattended autonomous execution relies on the host key
        // being learned automatically, exactly like the real MONIQUE_SSH_TRUST_ON_FIRST_USE config.
        commands = new CommandService(jdbc, cipher, ssh, new TransactionTemplate(new JdbcTransactionManager(source)), true, true);
        podsService = new PodService(jdbc, cipher);
        preferences = new AssistantPreferences(jdbc);
        memory = new MemoryService(jdbc);
        codex = mock(CodexClient.class);
        when(codex.keyConfigured()).thenReturn(true);
        autonomous = new AutonomousOperatorService(preferences, podsService, commands, codex, memory, jdbc,
            "gpt-test", "max", 16000);

        PodView pod = podsService.create(new CreatePod("autonomous-pod", "127.0.0.1", 22, "operator", "PASSWORD", "secret", List.of(), true));
        podId = pod.id();
    }

    @AfterEach void close() { commands.close(); }

    private void enableGlobalAutonomy(int intervalMinutes) {
        // Direct insert rather than preferences.save(): H2's PostgreSQL mode in this
        // test harness doesn't support the ON CONFLICT ... EXCLUDED upsert syntax that
        // save() uses (works fine against the real Postgres this app actually runs on).
        jdbc.update("""
            INSERT INTO assistant_preferences(id,display_name,language,noise_mode,allow_interruptions,work_conversation,
                autonomous_background_enabled,autonomous_interval_minutes)
            VALUES (1,'','auto','noisy',false,true,true,?)
            """, intervalMinutes);
    }

    @Test void tickDoesNothingWhenGlobalKillSwitchIsOff() {
        when(codex.ask(any(), any(), any(), any(), anyInt(), any())).thenThrow(new AssertionError("should not call OpenAI"));
        autonomous.tick();
        assertEquals(0, countRuns());
    }

    @Test void tickRunsDueAutonomousPodAndRecordsSummary() {
        enableGlobalAutonomy(30);
        var proposeArgs = Map.of("command", "echo hi", "purpose", "test", "timeout_seconds", 10);
        when(codex.ask(any(), any(), any(), any(), anyInt(), any()))
            .thenReturn(new CodexClient.Response("Checking in.", List.of(new CodexClient.ToolCall("propose_command", proposeArgs)), false))
            .thenReturn(new CodexClient.Response("Nothing else needed.", List.of(), false));

        autonomous.tick();

        assertEquals(1, countRuns());
        assertNotNull(jdbc.queryForObject("SELECT finished_at FROM autonomous_runs WHERE pod_id = ?",
            java.time.OffsetDateTime.class, podId));
        String summary = jdbc.queryForObject("SELECT summary FROM autonomous_runs WHERE pod_id = ?", String.class, podId);
        assertTrue(summary.contains("Nothing else needed"));

        List<CommandService.Job> jobs = commands.list(podId);
        assertEquals(1, jobs.size());
        assertEquals("SUCCEEDED", jobs.getFirst().status());

        String recalled = memory.recall(podId, 8);
        assertTrue(recalled.contains("Nothing else needed"));
    }

    @Test void tickDoesNotRerunAPodBeforeItsIntervalElapses() {
        enableGlobalAutonomy(30);
        when(codex.ask(any(), any(), any(), any(), anyInt(), any()))
            .thenReturn(new CodexClient.Response("All clear.", List.of(), false));

        autonomous.tick();
        autonomous.tick();

        assertEquals(1, countRuns());
        verify(codex, times(1)).ask(any(), any(), any(), any(), anyInt(), any());
    }

    @Test void disabledPodIsNeverPickedUpEvenWithGlobalSwitchOn() {
        enableGlobalAutonomy(30);
        podsService.setAutonomousEnabled(podId, false);
        when(codex.ask(any(), any(), any(), any(), anyInt(), any())).thenThrow(new AssertionError("should not call OpenAI"));

        autonomous.tick();

        assertEquals(0, countRuns());
    }

    private int countRuns() {
        return jdbc.queryForObject("SELECT count(*) FROM autonomous_runs", Integer.class);
    }
}
