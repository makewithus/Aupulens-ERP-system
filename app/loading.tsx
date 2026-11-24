import { Preloader } from "@/components/ui/Preloader";

export default function RootLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Preloader speedMs={25} />
    </div>
  );
}
