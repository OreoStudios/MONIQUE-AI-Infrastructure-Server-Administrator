package fr.oreostudios.monique;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestTemplate;

@SpringBootApplication
public class MoniqueApplication {
    // The WebMVC starter alone does not supply a RestClient.Builder bean in Boot 4.
    // Provider-bound AI requests use the shared builder; no secrets are configured here.
    @Bean
    RestClient.Builder restClientBuilder() {
        return RestClient.builder();
    }

    // RestClient's generic multipart body negotiation pulls in a reactive multipart
    // writer that fails at runtime on this WebMVC-only classpath (missing
    // org.reactivestreams.Publisher). RestTemplate writes multipart bodies
    // synchronously and has no such dependency; used only for the STT audio upload.
    @Bean
    RestTemplate multipartRestTemplate() {
        return new RestTemplate();
    }

    public static void main(String[] args) {
        SpringApplication.run(MoniqueApplication.class, args);
    }
}
