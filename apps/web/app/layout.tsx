import type { Metadata } from "next";
import type { ReactNode } from "react";
import { JetBrains_Mono, Parkinsans } from "next/font/google";
import "@tandem/cinnabar-tokens/tokens.css";
import "@tandem/cinnabar-ui/styles.css";
import "./globals.css";

const sans = Parkinsans({ subsets: ["latin"], variable: "--font-parkinsans" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains-mono" });

export const metadata: Metadata = {
  title: "Tandem · Parallax",
  description: "Parallax team publication, agent coordination and Git services.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
