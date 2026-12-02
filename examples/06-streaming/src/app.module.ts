import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { StreamingChatBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.streaming" (default version) or "global.streaming::1.0.0".
      versioning: [
        {
          baseGraphType: "global.streaming",
          versions: [
            {
              version: "1.0.0",
              builderClass: StreamingChatBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [StreamingChatBuilder],
})
export class AppModule {}
