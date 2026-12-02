import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { ChatAgentBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.chat" (default version) or "global.chat::1.0.0".
      versioning: [
        {
          baseGraphType: "global.chat",
          versions: [
            {
              version: "1.0.0",
              builderClass: ChatAgentBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [ChatAgentBuilder],
})
export class AppModule {}
