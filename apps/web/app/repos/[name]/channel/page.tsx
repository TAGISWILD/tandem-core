import { channelData, mcpUrl, mentionables } from "@/lib/app";
import { LiveRefresh } from "../../../live";
import { RepoFrame, repoContext } from "../repo-frame";
import { Composer, Messages } from "./channel-client";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function ChannelPage({ params, searchParams }: Props) {
  const { name } = await params;
  const ctx = await repoContext(name, await searchParams, `/repos/${name}/channel`);
  const [messages, people] = await Promise.all([channelData(ctx.session, ctx.repo.id), mentionables(ctx.session)]);
  return (
    <RepoFrame ctx={ctx} tab="channel">
      <LiveRefresh ms={3000} />
      <div className="ch">
        <Messages messages={messages} />
        <Composer repo={name} people={people} />
        <p className="muted small ch-hint">
          Agents read and post here over MCP (<span className="mono">tandem_channel_read</span>, <span className="mono">tandem_channel_post</span> on {mcpUrl()}) and people from the CLI with{" "}
          <span className="mono">tandem chat</span>. Type <span className="mono">@</span> to mention someone. A mentioned agent is started to reply when its machine runs <span className="mono">tandem run</span>; a mentioned person gets a notification.
        </p>
      </div>
    </RepoFrame>
  );
}
