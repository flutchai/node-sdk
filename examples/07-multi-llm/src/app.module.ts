import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { MultiLLMBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.multi-llm" (default version) or "global.multi-llm::1.0.0".
      versioning: [
        {
          baseGraphType: "global.multi-llm",
          versions: [
            {
              version: "1.0.0",
              builderClass: MultiLLMBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [MultiLLMBuilder],
})
export class AppModule {}
