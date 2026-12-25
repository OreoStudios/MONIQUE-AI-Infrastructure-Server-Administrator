package fr.oreostudios.monique.ai;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.util.LinkedMultiValueMap;
import org.springframework.util.MultiValueMap;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestClientResponseException;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.util.Map;

/**
 * Proxies speech-to-text and text-to-speech to MONIQUE's self-hosted engines so the
 * browser never talks to a third party for voice. Reasoning still goes through
 * AiController/OpenAI; this controller only handles audio in and audio out.
 *
 * The transcription upload uses RestTemplate rather than RestClient: RestClient's
 * generic multipart body negotiation in this Spring version pulls in a reactive
 * multipart writer that fails at runtime with a missing org.reactivestreams.Publisher
 * class on a plain WebMVC classpath. RestTemplate has written synchronous multipart
 * bodies since long before reactive streams existed and has no such dependency.
 */
@RestController
@RequestMapping("/api/voice")
public class VoiceProxyController {
    private final RestTemplate multipartClient;
    private final RestClient client;
    private final String sttBaseUrl;
    private final String sttModel;
    private final String ttsBaseUrl;
    private final String ttsVoice;

    public VoiceProxyController(RestTemplate multipartClient, RestClient.Builder builder,
            @Value("${monique.stt-base-url}") String sttBaseUrl,
            @Value("${monique.stt-model}") String sttModel,
            @Value("${monique.tts-base-url}") String ttsBaseUrl,
            @Value("${monique.tts-voice}") String ttsVoice) {
        this.multipartClient = multipartClient;
        this.client = builder.build();
        this.sttBaseUrl = sttBaseUrl;
        this.sttModel = sttModel;
        this.ttsBaseUrl = ttsBaseUrl;
        this.ttsVoice = ttsVoice;
    }

    public record Transcript(String text) { }
    public record SpeakRequest(String text) { }

    @ExceptionHandler(IllegalArgumentException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public Map<String, String> invalid(IllegalArgumentException e) {
        return Map.of("code", "VOICE_INVALID", "message", e.getMessage());
    }

    @PostMapping("/transcribe")
    @SuppressWarnings("unchecked")
    public Transcript transcribe(@RequestParam("audio") MultipartFile audio) {
        if (audio.isEmpty()) throw new IllegalArgumentException("No audio was captured.");
        String filename = audio.getOriginalFilename() == null || audio.getOriginalFilename().isBlank()
            ? "utterance.webm" : audio.getOriginalFilename();
        byte[] bytes;
        try {
            bytes = audio.getBytes();
        } catch (IOException e) {
            throw new IllegalArgumentException("Could not read the captured audio.");
        }
        var file = new ByteArrayResource(bytes) {
            @Override public String getFilename() { return filename; }
        };
        MultiValueMap<String, Object> body = new LinkedMultiValueMap<>();
        body.add("file", file);
        body.add("model", sttModel);
        Map<String, Object> result;
        try {
            result = multipartClient.postForObject(sttBaseUrl + "/v1/audio/transcriptions", body, Map.class);
        } catch (RestClientResponseException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                "The speech-to-text engine rejected the request (HTTP " + e.getStatusCode().value() + ").");
        } catch (RestClientException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                "The speech-to-text engine is unreachable. Check MONIQUE_STT_BASE_URL and that the service is running.");
        }
        if (result == null || !(result.get("text") instanceof String text))
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "The speech-to-text engine returned no transcript.");
        return new Transcript(text.strip());
    }

    @PostMapping("/speak")
    public ResponseEntity<byte[]> speak(@RequestBody SpeakRequest request) {
        if (request.text() == null || request.text().isBlank())
            throw new IllegalArgumentException("No text was provided to speak.");
        if (request.text().length() > 4000)
            throw new IllegalArgumentException("Text to speak is too long (maximum 4000 characters).");
        byte[] audio;
        try {
            audio = client.post()
                .uri(ttsBaseUrl + "/v1/audio/speech")
                .contentType(MediaType.APPLICATION_JSON)
                .body(Map.of("model", "kokoro", "input", request.text(), "voice", ttsVoice, "response_format", "mp3"))
                .retrieve()
                .body(byte[].class);
        } catch (RestClientResponseException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                "The text-to-speech engine rejected the request (HTTP " + e.getStatusCode().value() + ").");
        } catch (Exception e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                "The text-to-speech engine is unreachable. Check MONIQUE_TTS_BASE_URL and that the service is running.");
        }
        if (audio == null || audio.length == 0)
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "The text-to-speech engine returned no audio.");
        return ResponseEntity.ok()
            .contentType(MediaType.parseMediaType("audio/mpeg"))
            .header("Content-Disposition", ContentDisposition.inline().build().toString())
            .body(audio);
    }
}
