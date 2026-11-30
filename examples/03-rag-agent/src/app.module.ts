import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { RagAgentBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.rag" (default version) or "global.rag::1.0.0".
      versioning: [
        {
          baseGraphType: "global.rag",
          versions: [
            {
              version: "1.0.0",
              builderClass: RagAgentBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [RagAgentBuilder],
})
export class AppModule {}
