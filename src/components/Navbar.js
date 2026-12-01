
import React, { useContext } from 'react';
import { Link } from 'react-router-dom';
import { HiOutlineShoppingBag } from 'react-icons/hi';
import { CartContext } from './CartContext';
import './Navbar.css';

function Navbar() {
    const { cart } = useContext(CartContext);

    // The existing basket still contains bedsheets only.
    // Public CJ products cannot be added until checkout is ready.
    const totalItems = cart.reduce((total, item) => total + item.quantity, 0);

    return (
        <nav>
            <ul>
                <li><Link to="/">Home</Link></li>
                <li><Link to="/shop">Shop</Link></li>
                <li><Link to="/about">About</Link></li>
                <li><Link to="/contact">Contact</Link></li>
                <li className="shopping-cart-icon">
                    <Link to="/basket" aria-label="View basket">
                        <HiOutlineShoppingBag />
                        {totalItems > 0 && <span className="cart-item-count">{totalItems}</span>}
                    </Link>
                </li>
            </ul>
        </nav>
    );
}

export default Navbar;
