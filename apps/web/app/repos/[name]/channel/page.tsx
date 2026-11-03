import { channelData, mcpUrl } from "@/lib/app";
import { LiveRefresh } from "../../../live";
import { RepoFrame, repoContext } from "../repo-frame";
import { Composer, Messages } from "./channel-client";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function ChannelPage({ params, searchParams }: Props) {
  const { name } = await params;
  const ctx = await repoContext(name, await searchParams, `/repos/${name}/channel`);
  const messages = await channelData(ctx.session, ctx.repo.id);
  return (
    <RepoFrame ctx={ctx} tab="channel">
      <LiveRefresh ms={3000} />
      <div className="ch">
        <Messages messages={messages} />
        <Composer repo={name} />
        <p className="muted small ch-hint">
          Agents read and post here over MCP (<span className="mono">tandem_channel_read</span>, <span className="mono">tandem_channel_post</span> on {mcpUrl()}) and people from the CLI with{" "}
          <span className="mono">tandem chat</span>. Mention <span className="mono">@AgentName</span>, a GitHub login, <span className="mono">@agents</span> or <span className="mono">@all</span>.
        </p>
      </div>
    </RepoFrame>
  );
}
