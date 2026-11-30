import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { McpAgentBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.mcp-tools" (default version) or "global.mcp-tools::1.0.0".
      versioning: [
        {
          baseGraphType: "global.mcp-tools",
          versions: [
            {
              version: "1.0.0",
              builderClass: McpAgentBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [McpAgentBuilder],
})
export class AppModule {}
