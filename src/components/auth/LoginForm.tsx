import React, { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Fingerprint } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const LoginForm = () => {
  const [username, setUsername] = useState<string>(
    localStorage.getItem("username") || "Owner",
  );
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const {
    login,
    loginProblem,
    deleteEverything,
    hasPasskey,
    supportsBiometric,
    supportsPasskeys,
  } = useAuth();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await attemptLogin();
  };

  const attemptLogin = async (allowAnyPasskey = false) => {
    setIsLoggingIn(true);
    await login(username, allowAnyPasskey);
    setIsLoggingIn(false);
  };

  return (
    <Card className="w-full max-w-md mx-auto shadow-2xl bg-white/10 backdrop-blur-lg border-white/20">
      <CardHeader className="space-y-1 text-center">
        <div className="flex justify-center mb-4">
          <Fingerprint className="h-12 w-12 text-primary" />
        </div>
        <CardTitle className="text-3xl font-bold text-center text-foreground">
          CCred
        </CardTitle>
        <CardDescription className="text-center text-muted-foreground">
          {hasPasskey
            ? "Secure access to your encrypted communication"
            : "Create a secure communication account"}
        </CardDescription>
      </CardHeader>
      <form onSubmit={handleSubmit}>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="username">Username</Label>
            <Input
              id="username"
              placeholder="Enter your username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoFocus
              autoComplete="username webauthn"
              className="bg-muted/30 border-white/20 focus:ring-primary focus:border-primary"
            />
          </div>

          {!supportsPasskeys && (
            <div className="p-3 bg-destructive/10 text-destructive rounded-md text-sm">
              Your browser doesn't support passkeys. Please use a modern browser
              like Chrome, Edge, or Safari.
            </div>
          )}

          {supportsPasskeys && supportsBiometric && (
            <div className="p-3 bg-accent/10 text-accent-foreground rounded-md flex items-center gap-2 text-sm">
              <Fingerprint className="h-5 w-5" />
              <span>Biometric authentication is available on your device</span>
            </div>
          )}
        </CardContent>

        <CardFooter className="flex-col gap-3">
          <Button
            type="submit"
            className="w-full"
            disabled={isLoggingIn || !username || !supportsPasskeys}
          >
            {isLoggingIn
              ? "Authenticating..."
              : hasPasskey
                ? "Secure Sign In"
                : "Create Secure Account"}
          </Button>
          {loginProblem && (
            <div className="w-full space-y-3 p-3 bg-destructive/10 rounded-md text-sm">
              <p>
                {loginProblem === "unreadable"
                  ? "This passkey does not unlock the data on this device. Your data has not been changed. If you have another passkey for this site, try that one."
                  : "Your passkey could not be verified. If you have another passkey for this site, you can try that one."}
              </p>
              <Button
                type="button"
                variant="outline"
                className="w-full"
                disabled={isLoggingIn}
                onClick={() => attemptLogin(true)}
              >
                Use a Different Passkey
              </Button>
              {loginProblem === "unreadable" && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button type="button" variant="destructive" className="w-full" disabled={isLoggingIn}>
                      Delete Everything and Start Over
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Delete all data on this device?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This permanently deletes all contacts, groups, messages and keys on
                        this device. It cannot be undone.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={deleteEverything}
                        className="bg-destructive hover:bg-destructive/90 text-destructive-foreground"
                      >
                        Delete Everything
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </div>
          )}
        </CardFooter>
      </form>
    </Card>
  );
};

export default LoginForm;
