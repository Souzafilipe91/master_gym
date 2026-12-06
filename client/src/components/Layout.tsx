import { Sidebar } from "./Sidebar";
import { useAuth } from "@/_core/hooks/useAuth";
import { Dumbbell } from "lucide-react";
import { useEffect, useState } from "react";

interface LayoutProps {
  children: React.ReactNode;
}

export function Layout({ children }: LayoutProps) {
  const { loading, isAuthenticated } = useAuth();
  const [slowLoad, setSlowLoad] = useState(false);

  useEffect(() => {
    if (!loading) { setSlowLoad(false); return; }
    const t = setTimeout(() => setSlowLoad(true), 8000);
    return () => clearTimeout(t);
  }, [loading]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center px-6">
          <Dumbbell className="w-12 h-12 animate-spin mx-auto mb-4 text-primary" />
          {slowLoad ? (
            <>
              <p className="text-foreground font-medium mb-1">Servidor acordando...</p>
              <p className="text-muted-foreground text-sm max-w-xs mx-auto">
                O servidor ficou inativo. Aguarde até 60 segundos — carrega sozinho.
              </p>
            </>
          ) : (
            <p className="text-muted-foreground">Carregando...</p>
          )}
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <>{children}</>;
  }

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className="md:ml-64 min-h-screen pt-14 md:pt-0">
        {children}
      </main>
    </div>
  );
}
