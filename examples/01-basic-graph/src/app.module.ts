import { Module } from "@nestjs/common";
import { UniversalGraphModule } from "@flutchai/flutch-sdk";
import { BasicGraphBuilder } from "./graph.builder.js";

@Module({
  imports: [
    UniversalGraphModule.forRoot({
      // Requests name the graph as config.configurable.graphSettings.graphType:
      // "global.basic" (default version) or "global.basic::1.0.0".
      versioning: [
        {
          baseGraphType: "global.basic",
          versions: [
            {
              version: "1.0.0",
              builderClass: BasicGraphBuilder,
              isDefault: true,
            },
          ],
        },
      ],
    }),
  ],
  providers: [BasicGraphBuilder],
})
export class AppModule {}
