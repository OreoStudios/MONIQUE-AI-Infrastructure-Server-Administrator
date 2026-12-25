package fr.oreostudios.monique.ai;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.server.ResponseStatusException;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;

class VoiceProxyControllerTest {
    private static VoiceProxyController controller(RestTemplate restTemplate, RestClient.Builder builder) {
        return new VoiceProxyController(restTemplate, builder,
            "http://stt:8000", "Systran/faster-whisper-base", "http://kokoro-tts:8880", "af_heart");
    }
    private static VoiceProxyController controller(RestClient.Builder builder) {
        return controller(new RestTemplate(), builder);
    }

    @Test
    void transcribeReturnsEngineText() {
        var restTemplate = new RestTemplate();
        var mockServer = MockRestServiceServer.bindTo(restTemplate).build();
        mockServer.expect(requestTo("http://stt:8000/v1/audio/transcriptions"))
            .andExpect(method(org.springframework.http.HttpMethod.POST))
            .andRespond(withSuccess("""
                {"text":"restart the backend service"}
                """, MediaType.APPLICATION_JSON));
        var audio = new MockMultipartFile("audio", "utterance.webm", "audio/webm", new byte[]{1, 2, 3});
        var result = controller(restTemplate, RestClient.builder()).transcribe(audio);
        assertEquals("restart the backend service", result.text());
        mockServer.verify();
    }

    @Test
    void transcribeRejectsEmptyAudio() {
        var audio = new MockMultipartFile("audio", "utterance.webm", "audio/webm", new byte[0]);
        assertThrows(IllegalArgumentException.class, () -> controller(RestClient.builder()).transcribe(audio));
    }

    @Test
    void transcribeFailureIsReportedSafely() {
        var restTemplate = new RestTemplate();
        var mockServer = MockRestServiceServer.bindTo(restTemplate).build();
        mockServer.expect(requestTo("http://stt:8000/v1/audio/transcriptions"))
            .andRespond(withStatus(HttpStatus.INTERNAL_SERVER_ERROR)
                .contentType(MediaType.APPLICATION_JSON)
                .body("{\"detail\":\"do not expose this raw engine body\"}"));
        var audio = new MockMultipartFile("audio", "utterance.webm", "audio/webm", new byte[]{1, 2, 3});
        var error = assertThrows(ResponseStatusException.class,
            () -> controller(restTemplate, RestClient.builder()).transcribe(audio));
        assertEquals(HttpStatus.BAD_GATEWAY, error.getStatusCode());
        assertFalse(error.getReason().contains("do not expose"));
        mockServer.verify();
    }

    @Test
    void speakReturnsAudioBytes() {
        var builder = RestClient.builder();
        var mockServer = MockRestServiceServer.bindTo(builder).build();
        byte[] fakeMp3 = new byte[]{(byte) 0xFF, (byte) 0xFB, 0x00, 0x01};
        mockServer.expect(requestTo("http://kokoro-tts:8880/v1/audio/speech"))
            .andExpect(jsonPath("$.input").value("Restart queued."))
            .andExpect(jsonPath("$.voice").value("af_heart"))
            .andRespond(withSuccess(fakeMp3, MediaType.parseMediaType("audio/mpeg")));
        var response = controller(builder).speak(new VoiceProxyController.SpeakRequest("Restart queued."));
        assertArrayEquals(fakeMp3, response.getBody());
        assertEquals(MediaType.parseMediaType("audio/mpeg"), response.getHeaders().getContentType());
        mockServer.verify();
    }

    @Test
    void speakRejectsBlankText() {
        var controller = controller(RestClient.builder());
        assertThrows(IllegalArgumentException.class, () -> controller.speak(new VoiceProxyController.SpeakRequest(" ")));
    }

    @Test
    void speakFailureIsReportedSafely() {
        var builder = RestClient.builder();
        var mockServer = MockRestServiceServer.bindTo(builder).build();
        mockServer.expect(requestTo("http://kokoro-tts:8880/v1/audio/speech"))
            .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE)
                .contentType(MediaType.APPLICATION_JSON)
                .body("{\"detail\":\"do not expose this raw engine body\"}"));
        var error = assertThrows(ResponseStatusException.class,
            () -> controller(builder).speak(new VoiceProxyController.SpeakRequest("Hello")));
        assertEquals(HttpStatus.BAD_GATEWAY, error.getStatusCode());
        assertFalse(error.getReason().contains("do not expose"));
        mockServer.verify();
    }
}
