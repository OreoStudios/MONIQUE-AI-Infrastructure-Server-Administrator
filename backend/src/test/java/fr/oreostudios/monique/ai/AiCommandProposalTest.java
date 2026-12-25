package fr.oreostudios.monique.ai;

import fr.oreostudios.monique.execution.CommandService;
import fr.oreostudios.monique.pods.PodService;
import fr.oreostudios.monique.pods.PodModels.PodView;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import java.time.Instant;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;

class AiCommandProposalTest {
    private static AssistantPreferences preferences() {
        var p = org.mockito.Mockito.mock(AssistantPreferences.class);
        org.mockito.Mockito.when(p.get()).thenReturn(AssistantPreferences.defaults());
        return p;
    }

    @Test
    void modelCanOnlyProposeOnSelectedPodAndNeverApprove() {
        var builder = RestClient.builder();
        var server = MockRestServiceServer.bindTo(builder).build();
        var commands = mock(CommandService.class);
        var pods = mock(PodService.class);
        UUID pod = UUID.randomUUID();
        when(commands.enabled()).thenReturn(true);
        when(pods.find(pod)).thenReturn(new PodView(pod,"HetznerVPS","192.0.2.10",2222,"operator","PASSWORD",true,List.of(),Instant.now(),false));
        var job = new CommandService.Job(UUID.randomUUID(),pod,"uname -a","Inspect OS","PENDING",30,"",null,Instant.now().toString());
        when(commands.propose(pod,"uname -a","Inspect OS",30)).thenReturn(job);
        var json = tools.jackson.databind.json.JsonMapper.builder().build();
        String response = json.writeValueAsString(Map.of("status","completed","output",List.of(
            Map.of("type","function_call","name","propose_command","arguments",json.writeValueAsString(
                Map.of("command","uname -a","purpose","Inspect OS","timeout_seconds",30))))));
        server.expect(requestTo("https://api.openai.com/v1/responses"))
            .andExpect(jsonPath("$.tools[0].name").value("propose_command"))
            .andExpect(request -> {
                String body = ((org.springframework.mock.http.client.MockClientHttpRequest) request).getBodyAsString();
                var payload = json.readTree(body);
                String input = payload.get("input").asText();
                assertTrue(input.contains("already selected in the interface"));
                assertTrue(input.contains("Command proposal target: " + pod));
                assertTrue(input.contains("\"sshHost\":\"192.0.2.10\""));
                assertTrue(input.contains("\"sshPort\":2222"));
                assertTrue(input.contains("\"credentialStored\":true"));
                assertTrue(input.contains("\"optionalAddressCount\":0"));
                assertFalse(input.contains("0 configured IPs"));
            })
            .andRespond(withSuccess(response,MediaType.APPLICATION_JSON));
        var memory = mock(MemoryService.class);
        when(memory.recall(any(),anyInt())).thenReturn("");
        var controller = new AiController(pods,new CodexClient(builder,"test-key"),"gpt-6.3-astra","max",16000,commands,preferences(),memory);
        var answer = controller.chat(new AiController.ChatRequest("Inspect my VPS",List.of(pod)));
        assertFalse(answer.executed()); assertEquals(List.of(job),answer.jobs());
        verify(commands).propose(pod,"uname -a","Inspect OS",30);
        verify(commands,never()).approve(any());
        server.verify();
    }
}
