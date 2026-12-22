import logo from "../assets/logo.png";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
    FiHome,
    FiPackage,
    FiBox,
    FiUsers,
    FiCalendar,
    FiLogOut,
    FiUserCheck,
    FiX,
    FiDollarSign,
} from "react-icons/fi";

function Sidebar({
    isMobileOpen,
    isDesktop,
    onClose,
    onNavigate,
    sidebarRef,
}) {

    const location = useLocation();
    const navigate = useNavigate();

    const user = JSON.parse(localStorage.getItem("user"));
    const isOwner = user?.role === "owner";

    const menuItems = [
        {
            name: "Dashboard",
            path: "/dashboard",
            icon: <FiHome size={20} />,
        },
        {
            name: "Orders",
            path: "/orders",
            icon: <FiPackage size={20} />,
        },
        {
            name: "Customers",
            path: "/customers",
            icon: <FiUsers size={20} />,
        },
        {
            name: "Inventory",
            path: "/inventory",
            icon: <FiBox size={20} />,
        },
        {
            name: "Calendar",
            path: "/calendar",
            icon: <FiCalendar size={20} />,
        },

        ...(isOwner
            ? [
                  {
                      name: "Employees",
                      path: "/employees",
                      icon: <FiUserCheck size={20} />,
                  },
                  {
                      name: "Expenses",
                      path: "/expenses",
                      icon: <FiDollarSign size={20} />,
                  },
              ]
            : []),
    ];

    const handleLogout = () => {

        localStorage.removeItem("token");
        localStorage.removeItem("user");

        onNavigate();
        navigate("/login");

    };

    return (
        <aside
            id="sidebar-navigation"
            ref={sidebarRef}
            role={isMobileOpen ? "dialog" : undefined}
            aria-modal={isMobileOpen ? "true" : undefined}
            aria-label="Main navigation"
            aria-hidden={!isMobileOpen && !isDesktop}
            inert={!isMobileOpen && !isDesktop}
            tabIndex={-1}
            className={`
                fixed inset-y-0 left-0 z-50 h-screen w-72
                ${isMobileOpen ? "translate-x-0" : "-translate-x-full"}
                transition-transform duration-300 ease-in-out
                md:sticky md:top-0 md:bottom-auto md:z-auto md:translate-x-0 md:flex-shrink-0
                bg-white border-r border-pink-100 shadow-md flex flex-col
            `}
        >
            <div className="flex items-center justify-center border-b border-pink-100 py-6 md:py-8">

                <img
                    src={logo}
                    alt="Bakers_at_Home Logo"
                    className="w-24 h-24 object-contain"
                />

                <button
                    type="button"
                    aria-label="Close navigation menu"
                    onClick={onClose}
                    className="absolute right-4 top-4 inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 md:hidden"
                >
                    <FiX aria-hidden="true" size={22} />
                </button>

            </div>

            <nav aria-label="Main navigation" className="flex-1 px-4 py-6">

                <p className="text-xs uppercase tracking-widest text-gray-400 mb-4">
                    Navigation
                </p>

                <div className="flex flex-col gap-2">

                    {menuItems.map((item) => (

                        <Link
                            key={item.path}
                            to={item.path}
                            onClick={onNavigate}
                            aria-current={location.pathname === item.path ? "page" : undefined}
                            className={`
                                flex
                                items-center
                                gap-3
                                px-4
                                py-3
                                rounded-lg
                                transition-all
                                duration-200
                                ease-in-out
                                focus-visible:outline-none
                                focus-visible:ring-2
                                focus-visible:ring-pink-500
                                focus-visible:ring-offset-2
                                ${
                                    location.pathname === item.path
                                        ? "bg-pink-100 text-pink-600 font-semibold border-l-4 border-pink-500"
                                        : "text-gray-700 hover:bg-pink-50 hover:text-pink-600 hover:translate-x-1"
                                }
                            `}
                        >

                            {item.icon}

                            <span>{item.name}</span>

                        </Link>

                    ))}

                </div>

            </nav>

            <div className="p-4 border-t border-pink-100">

                <button
                    onClick={handleLogout}
                    className="
                        w-full
                        flex
                        items-center
                        gap-3
                        px-4
                        py-3
                        rounded-lg
                        text-red-500
                        hover:bg-red-50
                        hover:text-red-600
                        transition-all
                        duration-200
                        focus-visible:outline-none
                        focus-visible:ring-2
                        focus-visible:ring-pink-500
                        focus-visible:ring-offset-2
                    "
                >

                    <FiLogOut size={20} />

                    <span className="font-medium">
                        Logout
                    </span>

                </button>

            </div>

        </aside>
    );
}

export default Sidebar;