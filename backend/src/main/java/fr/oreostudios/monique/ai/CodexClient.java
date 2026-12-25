package fr.oreostudios.monique.ai;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Thin wrapper around OpenAI's Responses API, shared by AiController (operator-
 * present chat) and AutonomousOperatorService (unattended background check-ins).
 * Only the request/response mechanics live here; system-prompt construction,
 * tool-call side effects and error-code mapping stay with each caller.
 */
@Component
public class CodexClient {
    public record ToolCall(String name, Object arguments) { }
    public record Response(String text, List<ToolCall> toolCalls, boolean incomplete) { }

    private final RestClient client;
    private final String openaiKey;

    public CodexClient(RestClient.Builder builder, @Value("${OPENAI_API_KEY:}") String openaiKey) {
        this.client = builder.build();
        this.openaiKey = openaiKey;
    }

    public boolean keyConfigured() {
        return !openaiKey.isBlank();
    }

    @SuppressWarnings("unchecked")
    public Response ask(String model, String instructions, String input, String reasoningEffort,
                        int maxOutputTokens, List<Map<String, Object>> tools) {
        if (openaiKey.isBlank()) throw new IllegalStateException("OPENAI_API_KEY is not configured");
        Map<String, Object> body = new HashMap<>(Map.of(
            "model", model, "instructions", instructions, "input", input,
            "reasoning", Map.of("effort", reasoningEffort),
            "max_output_tokens", maxOutputTokens, "store", false
        ));
        if (tools != null && !tools.isEmpty()) {
            body.put("tools", tools);
            body.put("parallel_tool_calls", false);
        }
        Map<String, Object> result = client.post()
            .uri("https://api.openai.com/v1/responses")
            .headers(h -> h.setBearerAuth(openaiKey))
            .contentType(MediaType.APPLICATION_JSON)
            .body(body).retrieve().body(Map.class);
        if (result == null) throw new IllegalStateException("Empty provider response");
        boolean incomplete = "incomplete".equals(result.get("status"));
        List<Map<String, Object>> output = (List<Map<String, Object>>) result.get("output");
        if (output == null) throw new IllegalStateException("Missing provider output");
        StringBuilder text = new StringBuilder();
        List<ToolCall> calls = new ArrayList<>();
        for (Map<String, Object> item : output) {
            if ("function_call".equals(item.get("type")))
                calls.add(new ToolCall((String) item.get("name"), item.get("arguments")));
            Object list = item.get("content");
            if (!(list instanceof List<?> contents)) continue;
            for (Object part : contents) {
                if (part instanceof Map<?, ?> map && "output_text".equals(map.get("type")))
                    text.append(map.get("text"));
            }
        }
        return new Response(text.toString(), calls, incomplete);
    }
}
