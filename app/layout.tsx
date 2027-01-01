import type { Metadata } from "next";
import "./fonts.css";
import "./globals.css";
import { QueryProvider } from "@/components/providers/QueryProvider";
import { Tooltips } from "@/components/ui/Tooltips";

export const metadata: Metadata = {
  title: "Valryn Studio",
  description: "Cinematic film production with generated stills, video and sound",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="bg-bg text-ink antialiased selection:bg-ink selection:text-bg">
        <QueryProvider>{children}</QueryProvider>
        <Tooltips />
      </body>
    </html>
  );
}
