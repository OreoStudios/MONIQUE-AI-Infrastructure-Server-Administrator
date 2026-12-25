package fr.oreostudios.monique.ai;

import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.UUID;

@RestController
@RequestMapping("/api/memories")
public class MemoryController {
    private final MemoryService memory;
    public MemoryController(MemoryService memory) { this.memory = memory; }

    @GetMapping
    public List<MemoryService.Memory> list(@RequestParam(required = false) UUID podId) {
        return memory.recallEntries(podId, 20);
    }
}
