
import React from 'react';
import { Link } from 'react-router-dom';
import './Home.css';
import Product from './Product';
import DoubleBedsheetImage from '../images/double-bedsheet.jpg';
import SingleBedsheetImage from '../images/single-bedsheet.jpg';

function Home() {
  return (
    <div className="home-container">
      <h1>Welcome to Yearbe</h1>

      <div className="products-container">
        <Product
          title="White Fitted Double Bedsheet"
          price="11.99"
          description="High quality double bedsheet"
          imageUrl={DoubleBedsheetImage}
          detailPath="/double-bedsheet"
        />
        <Product
          title="White Fitted Single Bedsheet"
          price="9.99"
          description="Comfortable single bedsheet"
          imageUrl={SingleBedsheetImage}
          detailPath="/single-bedsheet"
        />
      </div>

      <section style={{ textAlign: 'center', margin: '32px auto', padding: '0 16px' }}>
        <h2>Explore more with Yearbe</h2>
        <p>Browse our growing range of fashion, home and lifestyle products.</p>
        <p>Our new catalogue is for browsing only until ordering launches.</p>
        <Link
          to="/shop"
          style={{
            display: 'inline-block',
            padding: '12px 22px',
            backgroundColor: '#87ceeb',
            color: '#111',
            borderRadius: 6,
            textDecoration: 'none',
            fontWeight: 'bold'
          }}
        >
          Explore the catalogue
        </Link>
      </section>
    </div>
  );
}

export default Home;
