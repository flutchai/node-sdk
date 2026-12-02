import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { ToolCallingAgentBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.tools" (default version) or "global.tools::1.0.0".
      versioning: [
        {
          baseGraphType: "global.tools",
          versions: [
            {
              version: "1.0.0",
              builderClass: ToolCallingAgentBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [ToolCallingAgentBuilder],
})
export class AppModule {}
