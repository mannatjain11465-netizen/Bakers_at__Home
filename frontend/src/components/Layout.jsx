import { useCallback, useEffect, useRef, useState } from "react";
import { FiMenu } from "react-icons/fi";
import Sidebar from "./Sidebar";

function Layout({ children }) {
    const [isDrawerOpen, setIsDrawerOpen] = useState(false);
    const [isDesktop, setIsDesktop] = useState(
        () => window.matchMedia("(min-width: 768px)").matches
    );
    const sidebarRef = useRef(null);

    const closeDrawer = useCallback(() => {
        setIsDrawerOpen(false);
    }, []);

    const restoreFocus = useCallback(() => {
        const menuButton = document.getElementById("mobile-menu-button");
        if (menuButton?.getClientRects().length > 0) {
            menuButton.focus();
            return;
        }

        sidebarRef.current?.querySelector("a[href]")?.focus();
    }, []);

    useEffect(() => {
        const mediaQuery = window.matchMedia("(min-width: 768px)");
        const handleBreakpointChange = (event) => {
            setIsDesktop(event.matches);
            if (event.matches) {
                setIsDrawerOpen(false);
            }
        };

        mediaQuery.addEventListener("change", handleBreakpointChange);

        return () => {
            mediaQuery.removeEventListener("change", handleBreakpointChange);
        };
    }, []);

    useEffect(() => {
        if (!isDrawerOpen || isDesktop) {
            return undefined;
        }

        const previousOverflow = document.body.style.overflow;
        const focusableSelector = [
            "a[href]",
            "button:not([disabled])",
            "input:not([disabled])",
            "select:not([disabled])",
            "textarea:not([disabled])",
            "[contenteditable='true']",
            "[tabindex]:not([tabindex='-1'])",
        ].join(", ");

        document.body.style.overflow = "hidden";

        const focusableElements = () => Array.from(
            sidebarRef.current?.querySelectorAll(focusableSelector) ?? []
        ).filter((element) => element.getClientRects().length > 0);

        const firstFocusable = focusableElements()[0];
        (firstFocusable ?? sidebarRef.current)?.focus();

        const handleDrawerKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                closeDrawer();
                return;
            }

            if (event.key !== "Tab") {
                return;
            }

            const elements = focusableElements();
            if (elements.length === 0) {
                event.preventDefault();
                sidebarRef.current?.focus();
                return;
            }

            const firstElement = elements[0];
            const lastElement = elements[elements.length - 1];
            const activeElement = document.activeElement;

            if (!sidebarRef.current?.contains(activeElement)) {
                event.preventDefault();
                firstElement.focus();
            } else if (event.shiftKey && activeElement === firstElement) {
                event.preventDefault();
                lastElement.focus();
            } else if (!event.shiftKey && activeElement === lastElement) {
                event.preventDefault();
                firstElement.focus();
            }
        };

        document.addEventListener("keydown", handleDrawerKeyDown);

        return () => {
            document.body.style.overflow = previousOverflow;
            document.removeEventListener("keydown", handleDrawerKeyDown);
            window.requestAnimationFrame(restoreFocus);
        };
    }, [closeDrawer, isDesktop, isDrawerOpen, restoreFocus]);

    const handleNavigation = () => {
        if (!isDrawerOpen || isDesktop) {
            return;
        }

        closeDrawer();
    };

    return (
        <div className="relative flex min-h-screen min-w-0 bg-rose-50">
            {isDrawerOpen && !isDesktop && (
                <button
                    type="button"
                    aria-label="Close navigation menu"
                    onClick={closeDrawer}
                    className="fixed inset-0 z-40 cursor-default bg-slate-950/40 md:hidden"
                />
            )}

            <Sidebar
                isMobileOpen={isDrawerOpen && !isDesktop}
                isDesktop={isDesktop}
                onClose={closeDrawer}
                onNavigate={handleNavigation}
                sidebarRef={sidebarRef}
            />

            <main
                inert={isDrawerOpen && !isDesktop}
                className="min-w-0 flex-1 px-4 py-6 md:p-8"
            >
                <div className="mb-5 md:hidden">
                    <button
                        id="mobile-menu-button"
                        type="button"
                        aria-label="Open navigation menu"
                        aria-expanded={isDrawerOpen && !isDesktop}
                        aria-controls="sidebar-navigation"
                        onClick={() => setIsDrawerOpen(true)}
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-pink-200 bg-white text-slate-700 shadow-sm hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2"
                    >
                        <FiMenu aria-hidden="true" size={22} />
                    </button>
                </div>
                {children}
            </main>
        </div>
    );
}

export default Layout;